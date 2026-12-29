using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.Net.Http.Headers;
using SubZeroDev.MCP.Contracts;

namespace SubZeroDev.MCP.Server;

// The steps of contract/spec/requests.md that come before a message is a call, and the record of a call
// that no handler took.
internal static class Http
{
    public const string InternalPath = "/__subzerodev-mcp";

    private static readonly object ExchangeKey = new();

    public static Exchange ExchangeOf(HttpContext context) =>
        context.Items[ExchangeKey] as Exchange
        ?? throw new InvalidOperationException("The request did not pass through UseContractMcpServer");

    // The host name of the Host header, without its port and ignoring case, is in the list.
    public static bool HostAllowed(string? header, IReadOnlyList<string> allowed)
    {
        if (header is null)
        {
            return false;
        }

        var end = header.StartsWith('[') ? header.IndexOf(']') + 1 : header.IndexOf(':');
        if (end < 0)
        {
            end = header.Length;
        }

        var name = header[..end];
        var port = header[end..];
        if (name.Length == 0
            || name.AsSpan(1, Math.Max(0, name.Length - 2)).IndexOfAny('[', ']') >= 0
            || (name[0] != '[' && name.IndexOfAny(['[', ']', '/', '@']) >= 0)
            || (port.Length > 0 && !(port[0] == ':' && port.Skip(1).All(char.IsAsciiDigit))))
        {
            return false;
        }

        return allowed.Any(entry => Ascii.EqualsIgnoreCase(entry, name));
    }

    // No header passes, else the whole value is an entry.
    public static bool OriginAllowed(string? header, IReadOnlyList<string> allowed) =>
        header is null || allowed.Any(entry => Ascii.EqualsIgnoreCase(entry, header));

    public static async Task Serve(HttpContext context, ContractServer server, RequestDelegate next)
    {
        try
        {
            await Gate(context, server, next).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (context.RequestAborted.IsCancellationRequested)
        {
            // There is no one to answer.
        }
        catch (Exception) when (!context.Response.HasStarted)
        {
            await Refuse(context, 500, "Internal error", -32603).ConfigureAwait(false);
        }
    }

    private static async Task Gate(HttpContext context, ContractServer server, RequestDelegate next)
    {
        var request = context.Request;
        var setup = server.Setup;
        var host = request.Headers.Host.Count == 1 ? request.Headers.Host[0] : null;
        var origin = request.Headers.TryGetValue(HeaderNames.Origin, out var origins) ? origins.ToString() : null;
        if (!HostAllowed(host, setup.AllowedHosts) || !OriginAllowed(origin, setup.AllowedOrigins))
        {
            await Refuse(context, 403, "Forbidden").ConfigureAwait(false);
            return;
        }

        if (await Body(context, setup.MaxRequestBytes).ConfigureAwait(false) is not { } body)
        {
            await Refuse(context, 413, "Request too large").ConfigureAwait(false);
            return;
        }

        var path = SentPath(context);
        var endpoint = setup.Endpoints.FirstOrDefault(
            e => string.Equals(request.PathBase.Value + e.Path, path, StringComparison.Ordinal));
        if (endpoint is null)
        {
            await Refuse(context, 404, "Not found").ConfigureAwait(false);
            return;
        }

        var caller = endpoint.AnonymousPermissions is { } anonymous
            ? new Caller(anonymous)
            : await Authenticate(server, request, endpoint.Id).ConfigureAwait(false);
        if (caller is null)
        {
            context.Response.Headers.WWWAuthenticate = "Bearer";
            await Refuse(context, 401, "Unauthorized").ConfigureAwait(false);
            return;
        }

        var message = new Message(default, "", "", "", null, Pipeline.NoArguments, false);
        var sent = body;
        if (HttpMethods.IsPost(request.Method))
        {
            if (!(MediaTypeHeaderValue.TryParse(request.ContentType, out var type)
                && type.MediaType.Equals("application/json", StringComparison.OrdinalIgnoreCase)))
            {
                await Refuse(context, 415, "Content-Type must be application/json").ConfigureAwait(false);
                return;
            }

            var json = body.AsMemory();
            if (json.Span.StartsWith(Encoding.UTF8.Preamble))
            {
                json = json[Encoding.UTF8.Preamble.Length..];
            }

            if (Message.Read(json) is not { } parsed)
            {
                await Refuse(context, 400, "Parse error", -32700).ConfigureAwait(false);
                return;
            }

            if (parsed.ForSdk.ValueKind == JsonValueKind.Array)
            {
                await Refuse(context, 400, "Batches are not supported", -32600).ConfigureAwait(false);
                return;
            }

            message = parsed;
            sent = JsonSerializer.SerializeToUtf8Bytes(parsed.ForSdk);
        }

        var (method, name) = (message.Method, message.Name);
        var exchange = new Exchange(endpoint, caller, body.Length)
        {
            Name = name,
            Uri = message.Uri,
            Cursor = message.Cursor,
            Arguments = message.Arguments,
            Aborted = context.RequestAborted,
        };
        var behind = method switch
        {
            "resources/list" => endpoint.Resources?.List.Tool,
            "resources/read" => endpoint.Resources?.Read.Tool,
            _ => null,
        };

        context.Items[ExchangeKey] = exchange;
        request.Body = new MemoryStream(sent, writable: false);
        request.ContentLength = sent.Length;

        // Every request stands alone, so a session a client names means nothing.
        request.Headers.Remove("Mcp-Session-Id");
        request.Path = InternalPath;
        try
        {
            if (message.Invalid)
            {
                await Refuse(context, 400, "Invalid request", -32600).ConfigureAwait(false);
            }
            else
            {
                await next(context).ConfigureAwait(false);
            }
        }
        finally
        {
            if ((method == "tools/call" || behind is not null) && exchange.Claim())
            {
                await server.Pipeline.Record(
                    exchange,
                    behind ?? name,
                    context.RequestAborted.IsCancellationRequested ? "canceled" : "rejected",
                    exchange.Started).ConfigureAwait(false);
            }
        }
    }

    private static async Task<Caller?> Authenticate(ContractServer server, HttpRequest request, string endpoint)
    {
        if (server.Options.Authenticate is not { } authenticate)
        {
            return null;
        }

        try
        {
            return await authenticate(request, endpoint).ConfigureAwait(false);
        }
        catch (Exception)
        {
            return null;
        }
    }

    // The body, or null when it is over the limit.
    private static async Task<byte[]?> Body(HttpContext context, long limit)
    {
        if (context.Request.ContentLength > limit)
        {
            return null;
        }

        using var held = new MemoryStream();
        var buffer = new byte[8192];
        int read;
        while ((read = await context.Request.Body.ReadAsync(buffer, context.RequestAborted).ConfigureAwait(false)) > 0)
        {
            if (held.Length + read > limit)
            {
                return null;
            }

            held.Write(buffer, 0, read);
        }

        return held.ToArray();
    }

    // The path as it was sent, without its query, so that an endpoint's path is matched exactly and not
    // after decoding or the removal of dot segments.
    private static string? SentPath(HttpContext context)
    {
        var target = context.Features.Get<IHttpRequestFeature>()?.RawTarget;
        if (string.IsNullOrEmpty(target))
        {
            return context.Request.PathBase.Value + context.Request.Path.Value;
        }

        var query = target.IndexOf('?', StringComparison.Ordinal);
        return query < 0 ? target : target[..query];
    }

    private static Task Refuse(HttpContext context, int status, string message, int code = -32000)
    {
        context.Response.StatusCode = status;
        return context.Response.WriteAsJsonAsync(
            new { jsonrpc = "2.0", error = new { code, message }, id = (string?)null },
            context.RequestAborted);
    }
}

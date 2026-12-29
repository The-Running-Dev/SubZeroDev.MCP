using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using ModelContextProtocol;
using ModelContextProtocol.Protocol;
using ModelContextProtocol.Server;
using SubZeroDev.MCP.Contracts;

namespace SubZeroDev.MCP.Server;

// What the MCP messages of one endpoint answer. HTTP and stdio both use it.
internal static class Protocol
{
    private const string Untrusted = "subzerodev/untrusted";

    private static readonly JsonSerializerOptions Sent = new() { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };

    public static void Configure(
        McpServerOptions options,
        ContractServer server,
        Endpoint endpoint,
        Func<JsonRpcRequest, Exchange> exchangeOf)
    {
        var pipeline = server.Pipeline;
        var handlers = new McpServerHandlers
        {
            ListToolsHandler = async (request, cancellationToken) =>
            {
                var exchange = exchangeOf(request.JsonRpcRequest);
                using var stop = Linked(exchange, cancellationToken);
                var tools = await pipeline.VisibleTools(exchange, stop.Token).ConfigureAwait(false);
                stop.Token.ThrowIfCancellationRequested();
                return new ListToolsResult { Tools = [.. tools.Select(Listed)] };
            },
            CallToolHandler = async (request, cancellationToken) =>
            {
                var exchange = Taken(exchangeOf(request.JsonRpcRequest));
                using var stop = Linked(exchange, cancellationToken);
                var outcome = await pipeline
                    .Call(exchange, exchange.Name, exchange.Arguments, stop.Token)
                    .ConfigureAwait(false);
                stop.Token.ThrowIfCancellationRequested();
                return Answer(exchange, outcome);
            },
        };

        if (endpoint.Resources is { } resources)
        {
            var list = endpoint.Tools[resources.List.Tool];
            var read = endpoint.Tools[resources.Read.Tool];
            handlers.ListResourcesHandler = async (request, cancellationToken) =>
            {
                var exchange = Taken(exchangeOf(request.JsonRpcRequest));
                using var stop = Linked(exchange, cancellationToken);
                if (exchange.Cursor is { } sent
                    && (sent.ValueKind != JsonValueKind.String || Message.Unreadable(sent)))
                {
                    var text = sent.ValueKind == JsonValueKind.String;
                    await server.Pipeline.Record(
                        exchange, resources.List.Tool, text ? "invalid_arguments" : "rejected", exchange.Started)
                        .ConfigureAwait(false);
                    throw text
                        ? Failed(exchange, new Outcome(Error: ErrorCodes.CursorInvalid))
                        : Refusal("Invalid params", McpErrorCode.InvalidParams, exchange);
                }

                return await List(
                    server, exchange, resources.List, list, exchange.Cursor?.GetString(), stop.Token)
                    .ConfigureAwait(false);
            };
            handlers.ListResourceTemplatesHandler = (_, _) =>
                ValueTask.FromResult(new ListResourceTemplatesResult { ResourceTemplates = [] });
            handlers.ReadResourceHandler = async (request, cancellationToken) =>
            {
                var exchange = Taken(exchangeOf(request.JsonRpcRequest));
                using var stop = Linked(exchange, cancellationToken);
                return await Read(
                    server, exchange, resources.Read, read, exchange.Uri, stop.Token).ConfigureAwait(false);
            };
        }

        options.ServerInfo = new Implementation { Name = server.Options.Name, Version = server.Options.Version };
        options.Capabilities = new ServerCapabilities
        {
            Tools = new ToolsCapability(),
            Resources = endpoint.Resources is null ? null : new ResourcesCapability(),
        };
        options.ToolCollection = null;
        options.ResourceCollection = null;
        options.PromptCollection = null;
        options.Handlers = handlers;

        // Refused here and not at the transport, so that a request is first checked like any other.
        options.Filters.Message.IncomingFilters.Add(next => (context, cancellationToken) =>
            context.JsonRpcMessage is JsonRpcRequest asked && Refused(asked.Method) is var (code, reason)
                ? throw new McpProtocolException(reason, code)
                : next(context, cancellationToken));

        // The SDK always says that it logs. This server does not.
        options.Filters.Message.OutgoingFilters.Add(next => (context, cancellationToken) =>
        {
            if (context.JsonRpcMessage is JsonRpcResponse { Result: JsonObject result }
                && result["capabilities"] is JsonObject capabilities)
            {
                capabilities.Remove("logging");
            }

            return next(context, cancellationToken);
        });
    }

    // Methods the SDK would answer and this server refuses. Nothing here changes while it runs, so no
    // subscription is held open.
    private static (McpErrorCode Code, string Message)? Refused(string method) => method switch
    {
        "subscriptions/listen" => (McpErrorCode.InternalError, "Subscription limit reached"),
        "logging/setLevel" => (McpErrorCode.MethodNotFound, "Method not found"),
        _ => null,
    };

    // Whoever takes a call records it: a handler here, or the transport when no handler ran.
    private static Exchange Taken(Exchange exchange) =>
        exchange.Claim() ? exchange : throw new OperationCanceledException();

    private static CancellationTokenSource Linked(Exchange exchange, CancellationToken token) =>
        CancellationTokenSource.CreateLinkedTokenSource(token, exchange.Aborted);

    private static Tool Listed(ExposedTool tool) => new()
    {
        Name = tool.Descriptor.Name,
        Title = tool.Descriptor.Title,
        Description = tool.Descriptor.Description,
        InputSchema = tool.Descriptor.InputSchema,
        OutputSchema = tool.Descriptor.OutputSchema,
        Annotations = new ToolAnnotations { ReadOnlyHint = tool.Descriptor.Effect == Effect.Read },
        Meta = Meta(tool),
    };

    private static JsonObject Meta(ExposedTool tool) => new() { [Untrusted] = tool.Descriptor.Output.Untrusted };

    private static McpProtocolException Refusal(
        string message, McpErrorCode code, Exchange exchange, Outcome? outcome = null)
    {
        var refusal = new McpProtocolException(message, code);
        if (outcome?.Error is { } error)
        {
            refusal.Data["code"] = error.Code;
            refusal.Data["category"] = error.Category;
            refusal.Data["retryable"] = outcome.Retryable;
        }

        refusal.Data["correlationId"] = exchange.CorrelationId;
        return refusal;
    }

    // A tool the caller does not see is answered like one that does not exist.
    private static CallToolResult Answer(Exchange exchange, Outcome outcome)
    {
        if (outcome.Unknown)
        {
            throw Refusal("Unknown tool", McpErrorCode.InvalidParams, exchange);
        }

        if (outcome.Error is not { } error)
        {
            return new CallToolResult
            {
                Content = [new TextContentBlock { Text = outcome.Text! }],
                StructuredContent = outcome.Result,
            };
        }

        var detail = new JsonObject
        {
            ["code"] = error.Code,
            ["category"] = error.Category,
            ["retryable"] = outcome.Retryable,
            ["correlationId"] = exchange.CorrelationId,
        };
        if (outcome.Paths is { } paths)
        {
            detail["paths"] = new JsonArray([.. paths.Select(path => (JsonNode)path)]);
        }

        return new CallToolResult
        {
            IsError = true,
            Content = [new TextContentBlock { Text = new JsonObject { ["error"] = detail }.ToJsonString(Sent) }],
        };
    }

    private static McpProtocolException Failed(Exchange exchange, Outcome outcome)
    {
        var code = outcome.Error!.Code;
        return Refusal(
            code,
            code.StartsWith("cursor_", StringComparison.Ordinal) ? McpErrorCode.InvalidParams : McpErrorCode.InternalError,
            exchange,
            outcome);
    }

    // The arguments a provider makes. Its code failing is an internal error, recorded like any other.
    private static async Task<T> Made<T>(ContractServer server, Exchange exchange, string tool, Func<T> make)
    {
        try
        {
            return make();
        }
        catch (Exception)
        {
            await server.Pipeline.Record(exchange, tool, ErrorCodes.Internal.Code, exchange.Started).ConfigureAwait(false);
            throw Failed(exchange, new Outcome(Error: ErrorCodes.Internal));
        }
    }

    private static async Task<ListResourcesResult> List(
        ContractServer server,
        Exchange exchange,
        ResourceList list,
        ExposedTool tool,
        string? cursor,
        CancellationToken cancel)
    {
        var arguments = await Made(server, exchange, list.Tool, () => list.Arguments(cursor)).ConfigureAwait(false);
        List<Resource> found = [];
        string? next = null;
        var outcome = await server.Pipeline.Call(exchange, list.Tool, arguments, cancel, result =>
        {
            var page = list.Page(result);
            found.AddRange(page.Resources.Select(entry => new Resource
            {
                Uri = entry.Uri,
                Name = entry.Name,
                Title = entry.Title,
                Description = entry.Description,
                MimeType = entry.MimeType,
                Meta = Meta(tool),
            }));
            next = page.NextCursor;
        }).ConfigureAwait(false);
        cancel.ThrowIfCancellationRequested();
        if (outcome.Unknown)
        {
            return new ListResourcesResult { Resources = [] };
        }

        if (outcome.Error == ErrorCodes.InvalidArguments)
        {
            outcome = new Outcome(Error: ErrorCodes.CursorInvalid);
        }

        return outcome.Error is null
            ? new ListResourcesResult { Resources = found, NextCursor = next }
            : throw Failed(exchange, outcome);
    }

    private static async Task<ReadResourceResult> Read(
        ContractServer server,
        Exchange exchange,
        ResourceRead read,
        ExposedTool tool,
        string? uri,
        CancellationToken cancel)
    {
        McpProtocolException Missing() => Refusal("Resource not found", McpErrorCode.InvalidParams, exchange);

        var arguments = uri is null
            ? null
            : await Made(server, exchange, read.Tool, () => read.Arguments(uri)).ConfigureAwait(false);
        if (arguments is not { } given)
        {
            await server.Pipeline.Record(exchange, read.Tool, "rejected", exchange.Started).ConfigureAwait(false);
            throw Missing();
        }

        var outcome = await server.Pipeline.Call(exchange, read.Tool, given, cancel).ConfigureAwait(false);
        cancel.ThrowIfCancellationRequested();
        if (outcome.Unknown || outcome.Error == ErrorCodes.NotFound || outcome.Error == ErrorCodes.InvalidArguments)
        {
            throw Missing();
        }

        return outcome.Error is null
            ? new ReadResourceResult
            {
                Contents =
                [
                    new TextResourceContents { Uri = uri!, MimeType = "application/json", Text = outcome.Text!, Meta = Meta(tool) },
                ],
            }
            : throw Failed(exchange, outcome);
    }
}

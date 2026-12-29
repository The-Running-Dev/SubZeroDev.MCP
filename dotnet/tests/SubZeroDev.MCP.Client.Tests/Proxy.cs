using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json.Nodes;

namespace SubZeroDev.MCP.Client.Tests;

// What the proxy answers in the host's place. Never leaves the request open.
internal sealed record Answer(
    int Status, JsonObject? Body = null, Uri? Location = null, string? Challenge = null)
{
    public static readonly Answer Never = new(0);
}

// Passes everything to the host but what `fault` takes, and counts what arrives.
internal sealed class Proxy : IDisposable
{
    private static readonly HttpClient Upstream = new();

    private readonly HttpListener listener = new();
    private readonly Uri host;
    private readonly Func<string?, Answer?> fault;
    private int calls;
    private int requests;

    public Proxy(Uri host, Func<string?, Answer?> fault)
    {
        this.host = host;
        this.fault = fault;
        using var free = new TcpListener(IPAddress.Loopback, 0);
        free.Start();
        var port = ((IPEndPoint)free.LocalEndpoint).Port;
        free.Stop();
        listener.Prefixes.Add($"http://127.0.0.1:{port}/");
        listener.Start();
        Url = new Uri($"http://127.0.0.1:{port}/mcp");
        _ = ServeAsync();
    }

    public Uri Url { get; }

    public int Calls => Volatile.Read(ref calls);

    public int Requests => Volatile.Read(ref requests);

    public void Dispose() => listener.Close();

    private async Task ServeAsync()
    {
        while (listener.IsListening)
        {
            HttpListenerContext context;
            try
            {
                context = await listener.GetContextAsync();
            }
            catch (Exception error) when (error is HttpListenerException or ObjectDisposedException)
            {
                return;
            }

            await AnswerAsync(context);
        }
    }

    private async Task AnswerAsync(HttpListenerContext context)
    {
        Interlocked.Increment(ref requests);
        using var reader = new StreamReader(context.Request.InputStream, Encoding.UTF8);
        var body = await reader.ReadToEndAsync();
        var message = body.Length > 0 ? JsonNode.Parse(body) : null;
        var method = message?["method"]?.GetValue<string>();
        if (method == "tools/call")
        {
            Interlocked.Increment(ref calls);
        }

        var response = context.Response;
        if (fault(method) is { } answer)
        {
            if (answer != Answer.Never)
            {
                await AnswerInsteadAsync(response, answer, message);
            }

            return;
        }

        using var forwarded = new HttpRequestMessage(new HttpMethod(context.Request.HttpMethod), host);
        if (body.Length > 0)
        {
            forwarded.Content = new ByteArrayContent(Encoding.UTF8.GetBytes(body));
        }

        foreach (var name in context.Request.Headers.AllKeys)
        {
            if (name is null or "Host" or "Connection" or "Content-Length")
            {
                continue;
            }

            if (!forwarded.Headers.TryAddWithoutValidation(name, context.Request.Headers[name]))
            {
                forwarded.Content?.Headers.TryAddWithoutValidation(name, context.Request.Headers[name]);
            }
        }

        using var answered = await Upstream.SendAsync(forwarded);
        response.StatusCode = (int)answered.StatusCode;
        await WriteAsync(
            response,
            answered.Content.Headers.ContentType?.ToString(),
            await answered.Content.ReadAsStringAsync());
    }

    private static Task AnswerInsteadAsync(HttpListenerResponse response, Answer answer, JsonNode? message)
    {
        response.StatusCode = answer.Status;
        if (answer.Location is { } location)
        {
            response.RedirectLocation = location.AbsoluteUri;
        }

        if (answer.Challenge is { } challenge)
        {
            response.AddHeader("WWW-Authenticate", challenge);
        }

        var reply = (JsonObject?)answer.Body?.DeepClone() ?? [];
        reply["jsonrpc"] = "2.0";
        reply["id"] = message?["id"]?.DeepClone();
        return WriteAsync(response, "application/json", reply.ToJsonString());
    }

    private static async Task WriteAsync(HttpListenerResponse response, string? type, string text)
    {
        var bytes = Encoding.UTF8.GetBytes(text);
        response.ContentType = type;
        response.ContentLength64 = bytes.Length;
        await response.OutputStream.WriteAsync(bytes);
        response.Close();
    }
}

using Microsoft.AspNetCore.Builder;
using Microsoft.Extensions.DependencyInjection;

namespace SubZeroDev.MCP.Server;

/// <summary>A server whose configuration and providers have passed the startup checks.</summary>
public sealed class ContractServer
{
    private ContractServer(ContractServerOptions options, Setup setup)
    {
        Options = options;
        Setup = setup;
        Pipeline = new Pipeline(options);
    }

    internal ContractServerOptions Options { get; }

    internal Setup Setup { get; }

    internal Pipeline Pipeline { get; }

    /// <summary>Runs the startup checks of contract/spec/configuration.md.</summary>
    /// <param name="options">What the server is built from.</param>
    /// <returns>The server.</returns>
    /// <exception cref="StartupException">The configuration or a provider is refused.</exception>
    public static ContractServer Create(ContractServerOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);
        return new ContractServer(options, Startup.Check(options.Config, options.Providers));
    }

    /// <summary>Serves one public endpoint over newline-delimited JSON-RPC until the input ends.</summary>
    /// <param name="endpointId">The id of a public endpoint.</param>
    /// <param name="input">What the client writes.</param>
    /// <param name="output">What the client reads.</param>
    /// <param name="cancellationToken">Stops serving.</param>
    /// <returns>A task that ends when serving does.</returns>
    public Task RunStdioAsync(
        string endpointId, Stream input, Stream output, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(input);
        ArgumentNullException.ThrowIfNull(output);
        var endpoint = Setup.Endpoints.FirstOrDefault(e => e.Id == endpointId && e.IsPublic)
            ?? throw new ArgumentException($"No public endpoint has the id {endpointId}", nameof(endpointId));
        return Stdio.Run(this, endpoint, input, output, cancellationToken);
    }
}

/// <summary>Puts a <see cref="ContractServer"/> into an ASP.NET application.</summary>
public static class ContractServerExtensions
{
    /// <summary>
    /// Registers the server. It owns the application's MCP registration, so register no other MCP
    /// server beside it.
    /// </summary>
    /// <param name="services">The application's services.</param>
    /// <param name="server">The server.</param>
    /// <returns>The services.</returns>
    public static IServiceCollection AddContractMcpServer(this IServiceCollection services, ContractServer server)
    {
        ArgumentNullException.ThrowIfNull(server);
        services.AddSingleton(server);
        services.AddRouting();
        services.AddMcpServer().WithHttpTransport(transport =>
        {
            transport.Stateless = true;
            transport.ConfigureSessionOptions = (context, options, _) =>
            {
                var exchange = Http.ExchangeOf(context);
                Protocol.Configure(options, server, exchange.Endpoint, _ => exchange);
                return Task.CompletedTask;
            };
        });
        return services;
    }

    /// <summary>
    /// Serves the configured endpoints. It answers every request that reaches it, so put other routes
    /// before it as middleware.
    /// </summary>
    /// <param name="app">The application.</param>
    /// <returns>The application.</returns>
    public static WebApplication UseContractMcpServer(this WebApplication app)
    {
        ArgumentNullException.ThrowIfNull(app);
        var server = app.Services.GetRequiredService<ContractServer>();
        app.Use(next => context => Http.Serve(context, server, next));
        app.UseRouting();
        app.MapMcp(Http.InternalPath);
        return app;
    }
}

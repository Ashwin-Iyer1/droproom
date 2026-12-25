using System.Collections.Concurrent;
using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace DroproomBridge;

/// <summary>
/// Loopback-only RFC 6455 WebSocket server with constant-time 128-bit token auth and
/// non-blocking per-client bounded queues (drops oldest audio, never drops state).
/// </summary>
public sealed class BridgeServer : IAsyncDisposable
{
    private const string WsGuid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
    private const int MaxHandshakeBytes = 8192;
    private const int MaxIncomingTextBytes = 65536;
    private const int AudioQueueCapacity = 16;   // ~160 ms at 10 ms/frame
    private const int StateQueueHardLimit = 4096;

    private readonly TcpListener _listener;
    private readonly byte[] _expectedTokenHash;
    private readonly ConcurrentDictionary<int, ClientSession> _clients = new();
    private readonly CancellationTokenSource _cts = new();
    private readonly TaskCompletionSource _firstClientTcs = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private int _nextClientId;
    private Task? _acceptTask;
    private SessionRecorder? _recorder;

    public int Port { get; }
    public string Token { get; }
    public int ClientCount => _clients.Count;
    public Task FirstClientConnected => _firstClientTcs.Task;

    public Action<ClientSession>? OnClientConnected;
    public Action<ClientSession>? OnClientRefresh;
    public Action<string, string?, string?>? OnAudioSource;
    public Action<int[]>? OnMidiOut;
    public Action<bool>? OnMidiEnable;

    public BridgeServer(string? fixedToken = null)
    {
        Token = fixedToken ?? Convert.ToHexString(RandomNumberGenerator.GetBytes(16)).ToLowerInvariant();
        _expectedTokenHash = SHA256.HashData(Encoding.UTF8.GetBytes(Token));
        _listener = new TcpListener(IPAddress.Loopback, 0);
        _listener.Start(backlog: 16);
        Port = ((IPEndPoint)_listener.LocalEndpoint).Port;
    }

    public void AttachRecorder(SessionRecorder? recorder) => _recorder = recorder;

    public void Start()
    {
        _acceptTask = Task.Run(() => AcceptLoopAsync(_cts.Token));
    }

    public bool ValidateToken(string? provided)
    {
        if (string.IsNullOrEmpty(provided)) return false;
        // Hashing both sides guarantees constant-time comparison even when input lengths differ.
        byte[] providedHash = SHA256.HashData(Encoding.UTF8.GetBytes(provided));
        return CryptographicOperations.FixedTimeEquals(providedHash, _expectedTokenHash);
    }

    public void BroadcastText(string json, bool record = true)
    {
        if (record) _recorder?.RecordText(json);
        if (_clients.IsEmpty) return;
        byte[] bytes = Encoding.UTF8.GetBytes(json);
        foreach (var kv in _clients)
        {
            kv.Value.EnqueueState(bytes);
        }
    }

    public void BroadcastAudio(byte[] audioPacket, bool record = true)
    {
        if (record) _recorder?.RecordAudioFrame(audioPacket);
        if (_clients.IsEmpty) return;
        foreach (var kv in _clients)
        {
            kv.Value.EnqueueAudio(audioPacket);
        }
    }

    private async Task AcceptLoopAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            TcpClient tcp;
            try
            {
                tcp = await _listener.AcceptTcpClientAsync(ct);
            }
            catch (OperationCanceledException)
            {
                break;
            }
            catch (ObjectDisposedException)
            {
                break;
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"[server] accept error: {ex.Message}");
                continue;
            }

            tcp.NoDelay = true;
            _ = Task.Run(() => HandleTcpClientAsync(tcp, ct), ct);
        }
    }

    private async Task HandleTcpClientAsync(TcpClient tcp, CancellationToken ct)
    {
        int id = Interlocked.Increment(ref _nextClientId);
        ClientSession? session = null;
        try
        {
            using (tcp)
            {
                // Enforce loopback strictly even on the peer endpoint.
                if (tcp.Client.RemoteEndPoint is IPEndPoint remote && !IPAddress.IsLoopback(remote.Address))
                {
                    return;
                }

                NetworkStream stream = tcp.GetStream();
                using var handshakeCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
                handshakeCts.CancelAfter(TimeSpan.FromSeconds(5));

                string? requestText = await ReadHttpRequestHeadersAsync(stream, handshakeCts.Token);
                if (requestText is null)
                {
                    await WriteHttpErrorAsync(stream, "400 Bad Request", handshakeCts.Token);
                    return;
                }

                if (!TryParseUpgradeRequest(requestText, out string? token, out string? wsKey, out int statusCode))
                {
                    string status = statusCode == 403 ? "403 Forbidden" : "400 Bad Request";
                    await WriteHttpErrorAsync(stream, status, handshakeCts.Token);
                    return;
                }

                if (!ValidateToken(token))
                {
                    await WriteHttpErrorAsync(stream, "403 Forbidden", handshakeCts.Token);
                    return;
                }

                string acceptKey = ComputeWebSocketAccept(wsKey!);
                string response =
                    "HTTP/1.1 101 Switching Protocols\r\n" +
                    "Upgrade: websocket\r\n" +
                    "Connection: Upgrade\r\n" +
                    $"Sec-WebSocket-Accept: {acceptKey}\r\n\r\n";
                await stream.WriteAsync(Encoding.ASCII.GetBytes(response), handshakeCts.Token);
                await stream.FlushAsync(handshakeCts.Token);

                using var ws = WebSocket.CreateFromStream(stream, new WebSocketCreationOptions
                {
                    IsServer = true,
                    KeepAliveInterval = TimeSpan.FromSeconds(15)
                });

                session = new ClientSession(id, ws, ct);
                _clients[id] = session;
                _firstClientTcs.TrySetResult();

                // Enqueue initial state snapshot before starting send/receive pumps.
                OnClientConnected?.Invoke(session);

                Task sendTask = session.RunSendLoopAsync();
                Task recvTask = RunReceiveLoopAsync(session, ws, session.Token);

                await Task.WhenAny(sendTask, recvTask);
                session.Cancel();
                try { await Task.WhenAll(sendTask, recvTask); } catch { }
            }
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            Console.Error.WriteLine($"[server] client {id} closed with error: {ex.Message}");
        }
        finally
        {
            if (session is not null)
            {
                _clients.TryRemove(id, out _);
                session.Dispose();
            }
        }
    }

    private async Task RunReceiveLoopAsync(ClientSession session, WebSocket ws, CancellationToken ct)
    {
        byte[] buf = new byte[4096];
        using var ms = new MemoryStream();

        while (!ct.IsCancellationRequested && ws.State == WebSocketState.Open)
        {
            WebSocketReceiveResult res;
            try
            {
                res = await ws.ReceiveAsync(buf, ct);
            }
            catch (OperationCanceledException)
            {
                break;
            }
            catch (WebSocketException)
            {
                break;
            }

            if (res.MessageType == WebSocketMessageType.Close)
            {
                try
                {
                    await ws.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, "bye", CancellationToken.None);
                }
                catch { }
                break;
            }

            if (res.MessageType != WebSocketMessageType.Text)
            {
                continue;
            }

            if (ms.Length + res.Count > MaxIncomingTextBytes)
            {
                Console.Error.WriteLine($"[server] client {session.Id} exceeded max incoming message size");
                break;
            }

            ms.Write(buf, 0, res.Count);
            if (!res.EndOfMessage) continue;

            byte[] msgBytes = ms.ToArray();
            ms.SetLength(0);
            HandleClientMessage(session, msgBytes);
        }
    }

    private void HandleClientMessage(ClientSession session, byte[] utf8)
    {
        try
        {
            using var doc = JsonDocument.Parse(utf8);
            var root = doc.RootElement;
            if (!root.TryGetProperty("type", out var typeProp) || typeProp.ValueKind != JsonValueKind.String)
                return;

            string? type = typeProp.GetString();
            switch (type)
            {
                case "ping":
                    if (root.TryGetProperty("id", out var idProp) && idProp.TryGetInt32(out int pingId))
                    {
                        var pong = new PongMsg("pong", pingId, Clock.NowMs());
                        session.EnqueueStateText(Protocol.Serialize(pong));
                    }
                    break;

                case "audioSource":
                    if (root.TryGetProperty("source", out var srcProp) && srcProp.ValueKind == JsonValueKind.String)
                    {
                        string source = srcProp.GetString() ?? "rekordbox";
                        string? deviceId = root.TryGetProperty("deviceId", out var dProp) && dProp.ValueKind == JsonValueKind.String
                            ? dProp.GetString() : null;
                        string? processName = root.TryGetProperty("processName", out var pProp) && pProp.ValueKind == JsonValueKind.String
                            ? pProp.GetString() : null;
                        OnAudioSource?.Invoke(source, deviceId, processName);
                    }
                    break;

                case "midiOut":
                    if (root.TryGetProperty("data", out var dataProp) && dataProp.ValueKind == JsonValueKind.Array)
                    {
                        int len = dataProp.GetArrayLength();
                        if (len > 0 && len <= 1024)
                        {
                            int[] data = new int[len];
                            int idx = 0;
                            foreach (var el in dataProp.EnumerateArray())
                            {
                                if (el.TryGetInt32(out int b)) data[idx++] = b & 0xFF;
                            }
                            if (idx == len) OnMidiOut?.Invoke(data);
                        }
                    }
                    break;

                case "midiEnable":
                    if (root.TryGetProperty("enabled", out var enProp) &&
                        (enProp.ValueKind == JsonValueKind.True || enProp.ValueKind == JsonValueKind.False))
                    {
                        OnMidiEnable?.Invoke(enProp.GetBoolean());
                    }
                    break;

                case "refresh":
                    OnClientRefresh?.Invoke(session);
                    break;
            }
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[server] bad JSON from client {session.Id}: {ex.Message}");
        }
    }

    private static async Task<string?> ReadHttpRequestHeadersAsync(NetworkStream stream, CancellationToken ct)
    {
        byte[] buf = new byte[MaxHandshakeBytes];
        int total = 0;
        while (total < buf.Length)
        {
            int n = await stream.ReadAsync(buf.AsMemory(total, buf.Length - total), ct);
            if (n == 0) return null;
            total += n;
            // Search for \r\n\r\n terminator.
            for (int i = Math.Max(0, total - n - 3); i + 3 < total; i++)
            {
                if (buf[i] == '\r' && buf[i + 1] == '\n' && buf[i + 2] == '\r' && buf[i + 3] == '\n')
                {
                    return Encoding.ASCII.GetString(buf, 0, i + 4);
                }
            }
        }
        return null;
    }

    private static bool TryParseUpgradeRequest(string request, out string? token, out string? wsKey, out int errorCode)
    {
        token = null;
        wsKey = null;
        errorCode = 400;

        string[] lines = request.Split("\r\n", StringSplitOptions.RemoveEmptyEntries);
        if (lines.Length == 0) return false;

        string[] reqLine = lines[0].Split(' ');
        if (reqLine.Length < 3 || !string.Equals(reqLine[0], "GET", StringComparison.Ordinal)) return false;

        string target = reqLine[1];
        string path = target;
        string query = "";
        int qIdx = target.IndexOf('?');
        if (qIdx >= 0)
        {
            path = target[..qIdx];
            query = target[(qIdx + 1)..];
        }
        if (path != "/" && path != "")
        {
            errorCode = 403;
            return false;
        }

        // Extract token from query string.
        foreach (string pair in query.Split('&', StringSplitOptions.RemoveEmptyEntries))
        {
            int eq = pair.IndexOf('=');
            if (eq > 0)
            {
                string k = Uri.UnescapeDataString(pair[..eq]);
                if (string.Equals(k, "token", StringComparison.Ordinal))
                {
                    token = Uri.UnescapeDataString(pair[(eq + 1)..]);
                    break;
                }
            }
        }

        bool hasUpgradeWs = false;
        bool hasConnUpgrade = false;
        bool hasVersion13 = false;

        for (int i = 1; i < lines.Length; i++)
        {
            int colon = lines[i].IndexOf(':');
            if (colon <= 0) continue;
            string name = lines[i][..colon].Trim();
            string val = lines[i][(colon + 1)..].Trim();

            if (name.Equals("Upgrade", StringComparison.OrdinalIgnoreCase))
            {
                if (val.Equals("websocket", StringComparison.OrdinalIgnoreCase)) hasUpgradeWs = true;
            }
            else if (name.Equals("Connection", StringComparison.OrdinalIgnoreCase))
            {
                if (val.Contains("upgrade", StringComparison.OrdinalIgnoreCase)) hasConnUpgrade = true;
            }
            else if (name.Equals("Sec-WebSocket-Key", StringComparison.OrdinalIgnoreCase))
            {
                wsKey = val;
            }
            else if (name.Equals("Sec-WebSocket-Version", StringComparison.OrdinalIgnoreCase))
            {
                if (val == "13") hasVersion13 = true;
            }
        }

        if (!hasUpgradeWs || !hasConnUpgrade || !hasVersion13 || string.IsNullOrWhiteSpace(wsKey))
        {
            errorCode = 400;
            return false;
        }

        if (string.IsNullOrEmpty(token))
        {
            errorCode = 403;
            return false;
        }

        return true;
    }

    private static string ComputeWebSocketAccept(string wsKey)
    {
        byte[] sha1 = SHA1.HashData(Encoding.ASCII.GetBytes(wsKey.Trim() + WsGuid));
        return Convert.ToBase64String(sha1);
    }

    private static async Task WriteHttpErrorAsync(NetworkStream stream, string status, CancellationToken ct)
    {
        try
        {
            byte[] bytes = Encoding.ASCII.GetBytes($"HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
            await stream.WriteAsync(bytes, ct);
            await stream.FlushAsync(ct);
        }
        catch { }
    }

    public async ValueTask DisposeAsync()
    {
        _cts.Cancel();
        try { _listener.Stop(); } catch { }
        foreach (var kv in _clients) kv.Value.Cancel();
        if (_acceptTask is not null)
        {
            try { await _acceptTask.WaitAsync(TimeSpan.FromSeconds(2)); } catch { }
        }
        _cts.Dispose();
    }

    /// <summary>
    /// Represents one connected WebSocket client with prioritized state queue (never drops state)
    /// and bounded ring-buffer audio queue (drops oldest audio on backpressure).
    /// </summary>
    public sealed class ClientSession : IDisposable
    {
        private readonly WebSocket _ws;
        private readonly CancellationTokenSource _cts;
        private readonly object _gate = new();
        private readonly Queue<byte[]> _stateQueue = new(64);
        private readonly Queue<byte[]> _audioQueue = new(AudioQueueCapacity);
        private readonly SemaphoreSlim _signal = new(0, int.MaxValue);
        private long _droppedAudio;
        private bool _disposed;

        public int Id { get; }
        public CancellationToken Token => _cts.Token;
        public long DroppedAudioFrames => Volatile.Read(ref _droppedAudio);

        public ClientSession(int id, WebSocket ws, CancellationToken serverCt)
        {
            Id = id;
            _ws = ws;
            _cts = CancellationTokenSource.CreateLinkedTokenSource(serverCt);
        }

        public void EnqueueStateText(string json) => EnqueueState(Encoding.UTF8.GetBytes(json));

        public void EnqueueState(byte[] utf8Bytes)
        {
            if (_disposed || _cts.IsCancellationRequested) return;
            bool shouldDisconnect = false;
            lock (_gate)
            {
                if (_disposed) return;
                if (_stateQueue.Count >= StateQueueHardLimit)
                {
                    // Client is completely stalled and unable to drain state; evict it instead of dropping state or leaking RAM.
                    shouldDisconnect = true;
                }
                else
                {
                    _stateQueue.Enqueue(utf8Bytes);
                    _signal.Release();
                }
            }
            if (shouldDisconnect)
            {
                Console.Error.WriteLine($"[server] disconnecting stalled client {Id} (state queue hit {StateQueueHardLimit})");
                Cancel();
            }
        }

        public void EnqueueAudio(byte[] packet)
        {
            if (_disposed || _cts.IsCancellationRequested) return;
            lock (_gate)
            {
                if (_disposed) return;
                if (_audioQueue.Count >= AudioQueueCapacity)
                {
                    _audioQueue.Dequeue();
                    Interlocked.Increment(ref _droppedAudio);
                }
                else
                {
                    _signal.Release();
                }
                _audioQueue.Enqueue(packet);
            }
        }

        public async Task RunSendLoopAsync()
        {
            var ct = _cts.Token;
            while (!ct.IsCancellationRequested && _ws.State == WebSocketState.Open)
            {
                try
                {
                    await _signal.WaitAsync(ct);
                }
                catch (OperationCanceledException)
                {
                    break;
                }

                // Always prioritize state frames ahead of audio frames.
                while (!ct.IsCancellationRequested && _ws.State == WebSocketState.Open)
                {
                    byte[]? payload = null;
                    WebSocketMessageType msgType = WebSocketMessageType.Text;

                    lock (_gate)
                    {
                        if (_stateQueue.Count > 0)
                        {
                            payload = _stateQueue.Dequeue();
                            msgType = WebSocketMessageType.Text;
                        }
                        else if (_audioQueue.Count > 0)
                        {
                            payload = _audioQueue.Dequeue();
                            msgType = WebSocketMessageType.Binary;
                        }
                    }

                    if (payload is null) break;

                    try
                    {
                        using var sendCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
                        sendCts.CancelAfter(TimeSpan.FromSeconds(5));
                        await _ws.SendAsync(payload, msgType, endOfMessage: true, sendCts.Token);
                    }
                    catch
                    {
                        Cancel();
                        return;
                    }
                }
            }
        }

        public void Cancel()
        {
            try { _cts.Cancel(); } catch { }
        }

        public void Dispose()
        {
            lock (_gate)
            {
                if (_disposed) return;
                _disposed = true;
                _stateQueue.Clear();
                _audioQueue.Clear();
            }
            _cts.Dispose();
            _signal.Dispose();
        }
    }
}

using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Security.Cryptography;
using System.ServiceProcess;
using System.Text.RegularExpressions;
using System.Threading;

public sealed class CanopusService : ServiceBase {
    private readonly string root = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location);
    private readonly object gate = new object();
    private readonly object logGate = new object();
    private Process child;
    private Thread monitor;
    private bool stopping;
    private bool childStarted;

    private string Bin { get { return Path.Combine(root, "bin"); } }
    private string Data { get { return Path.Combine(root, "data"); } }
    private string Binary { get { return InBin("canopus-windows-x86_64.exe"); } }
    private string InBin(string name) { return Path.Combine(Bin, name); }

    public static void Main(string[] args) {
        ServiceBase.Run(new CanopusService { ServiceName = args[0], CanStop = true, CanShutdown = true });
    }

    protected override void OnStart(string[] args) {
        lock (gate) {
            stopping = false;
            monitor = new Thread(Run) { IsBackground = true, Name = "Canopus daemon supervisor" };
            monitor.Start();
        }
    }

    private string ReadOperation(string name) {
        string id = File.ReadAllLines(InBin(name))[0];
        if (!Regex.IsMatch(id, "\\A[0-9a-f]{48}\\z")) throw new IOException("Invalid update operation ID.");
        return id;
    }

    private void Replace(string source, string destination) {
        if (File.Exists(destination)) File.Replace(source, destination, null);
        else File.Move(source, destination);
    }

    private void WriteMarker(string name, params string[] lines) {
        string path = InBin(name);
        using (var file = new FileStream(path + ".new", FileMode.Create, FileAccess.Write, FileShare.None))
        using (var writer = new StreamWriter(file)) {
            foreach (string line in lines) writer.WriteLine(line);
            writer.Flush();
            file.Flush(true);
        }
        Replace(path + ".new", path);
    }

    private void CopyBinary(string source, string destination) {
        string temporary = destination + ".new";
        File.Copy(source, temporary, true);
        using (var file = new FileStream(temporary, FileMode.Open, FileAccess.Write, FileShare.None)) file.Flush(true);
        Replace(temporary, destination);
    }

    private void Finish(string id, string phase, string reason) {
        WriteMarker("update-result", id, phase, reason);
        ClearTrial();
        File.Delete(InBin("update-candidate"));
    }

    private void ClearTrial() {
        File.Delete(InBin("update-request"));
        File.Delete(InBin("update-ready"));
        File.Delete(InBin("update-trial"));
    }

    private void RecoverTrial(string reason) {
        string id = ReadOperation("update-trial");
        string result = InBin("update-result");
        if (File.Exists(result)) {
            string[] lines = File.ReadAllLines(result);
            if (lines.Length == 3 && lines[0] == id && lines[1] == "succeeded") {
                ClearTrial();
                return;
            }
        }
        CopyBinary(InBin("canopus.previous"), Binary);
        Finish(id, "rolled_back", reason);
    }

    private string Activate() {
        if (File.Exists(InBin("update-trial"))) {
            RecoverTrial("service stopped before the new version confirmed readiness");
            return "";
        }
        if (!File.Exists(InBin("update-request"))) return "";
        string id = ReadOperation("update-request");
        string digest = File.ReadAllLines(InBin("update-request"))[1];
        string candidate = InBin("update-candidate");
        string hash = "";
        if (File.Exists(candidate)) {
            using (var file = File.OpenRead(candidate))
            using (var sha = SHA256.Create()) {
                hash = BitConverter.ToString(sha.ComputeHash(file)).Replace("-", "").ToLowerInvariant();
            }
        }
        if (hash == "" || hash != digest) {
            Finish(id, "failed", "staged binary failed SHA-256 verification at restart");
            return "";
        }
        CopyBinary(Binary, InBin("canopus.previous"));
        WriteMarker("update-trial", id);
        File.Delete(InBin("update-ready"));
        Replace(candidate, Binary);
        return id;
    }

    private void Run() {
        string trial = "";
        try {
            lock (gate) {
                if (stopping) return;
                trial = Activate();
                var info = new ProcessStartInfo {
                    FileName = Binary, Arguments = "daemon start --instance \"" + Data + "\"",
                    WorkingDirectory = Data, UseShellExecute = false, CreateNoWindow = true,
                    RedirectStandardOutput = true, RedirectStandardError = true
                };
                info.EnvironmentVariables["CANOPUS_DAEMON_UPDATE_BIN"] = Bin;
                info.EnvironmentVariables["CANOPUS_DAEMON_UPDATE_PLATFORM"] = "windows";
                info.EnvironmentVariables["CANOPUS_DAEMON_UPDATE_TRIAL"] = trial;
                child = new Process { StartInfo = info };
                child.OutputDataReceived += (sender, e) => Log(e.Data);
                child.ErrorDataReceived += (sender, e) => Log(e.Data);
                childStarted = child.Start();
                child.BeginOutputReadLine();
                child.BeginErrorReadLine();
            }
            if (trial != "" && !ConfirmTrial(trial)) return;
            child.WaitForExit();
            lock (gate) {
                if (stopping) return;
                if (File.Exists(InBin("update-request"))) Environment.Exit(75);
                if (child.ExitCode != 0) Environment.Exit(child.ExitCode);
            }
            // ServiceBase.Stop calls OnStop. Run it off the monitor thread.
            ThreadPool.QueueUserWorkItem(ignored => Stop());
        } catch (Exception error) {
            Log(error.ToString());
            lock (gate) {
                if (!stopping) {
                    StopChild();
                    if (trial != "" && File.Exists(InBin("update-trial"))) {
                        RecoverTrial("new version could not be started or monitored");
                    }
                    // SCM applies this instance's configured recovery action.
                    Environment.Exit(75);
                }
            }
        }
    }

    private bool ConfirmTrial(string id) {
        var timer = Stopwatch.StartNew();
        string ready = InBin("update-ready");
        while (timer.Elapsed < TimeSpan.FromSeconds(45)) {
            lock (gate) {
                if (stopping) return false;
                if (child.HasExited) break;
                if (File.Exists(ready) && File.ReadAllText(ready).Trim() == id) {
                    Finish(id, "succeeded", "new version confirmed readiness");
                    return true;
                }
            }
            Thread.Sleep(200);
        }
        lock (gate) {
            if (stopping) return false;
            bool exited = child.HasExited;
            StopChild();
            RecoverTrial(exited ? "new version exited before confirming readiness" : "new version timed out before confirming readiness");
            Environment.Exit(75);
        }
        return false;
    }

    private void Log(string line) {
        if (line == null) return;
        lock (logGate) {
            string path = Path.Combine(Data, "service.log");
            try {
                if (File.Exists(path) && new FileInfo(path).Length > 1048576) {
                    File.Delete(path + ".1");
                    File.Move(path, path + ".1");
                }
                File.AppendAllText(path, DateTime.UtcNow.ToString("o") + " " + line + Environment.NewLine);
            } catch (IOException) {}
        }
    }

    private void StopChild() {
        if (!childStarted || child.HasExited) return;
        var kill = new ProcessStartInfo {
            FileName = Path.Combine(Environment.SystemDirectory, "taskkill.exe"),
            Arguments = "/PID " + child.Id + " /T /F",
            UseShellExecute = false, CreateNoWindow = true
        };
        using (var killer = Process.Start(kill)) killer.WaitForExit(5000);
        if (!child.WaitForExit(3000) && !child.HasExited) {
            child.Kill();
            child.WaitForExit(3000);
        }
    }

    protected override void OnShutdown() { OnStop(); }

    protected override void OnStop() {
        lock (gate) {
            stopping = true;
            StopChild();
        }
        if (monitor != null && monitor.Join(15000) && child != null) child.Dispose();
    }
}

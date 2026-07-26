# Runs $env:RUNSCRIPT_CMD via cmd.exe, relaying its stdout, and kills its whole
# tree if the plugin process ($env:RUNSCRIPT_PARENT) goes away, so scripts
# never outlive Stream Deck.
#
# The child is placed in a Job Object with KILL_ON_JOB_CLOSE: if this watchdog
# dies for ANY reason (including being force-killed before the polling loop can
# react), the OS closes the job handle and terminates the child's entire tree.
$parentPid = [int]$env:RUNSCRIPT_PARENT

# JobKill.dll is precompiled at build time (see repo README); loading it is
# ~instant. Fall back to compiling inline if it's missing.
$dll = Join-Path $PSScriptRoot "JobKill.dll"
if (Test-Path $dll) {
    Add-Type -Path $dll
} else {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class JobKill {
    [StructLayout(LayoutKind.Sequential)] struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
        public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit;
        public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)] struct IO_COUNTERS {
        public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount,
                     ReadTransferCount, WriteTransferCount, OtherTransferCount;
    }
    [StructLayout(LayoutKind.Sequential)] struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation; public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateJobObject(IntPtr attrs, string name);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int cls, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, int len);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    static IntPtr job; // held open for the watchdog's lifetime

    public static bool Attach(IntPtr processHandle) {
        job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) return false;
        var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        info.BasicLimitInformation.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if (!SetInformationJobObject(job, 9, ref info, Marshal.SizeOf(info))) return false;
        return AssignProcessToJobObject(job, processHandle);
    }
}
'@
}

# RUNSCRIPT_SHOW=1 runs the command in a visible terminal window instead of
# hidden-with-captured-stdout (output then goes to the window, not the key).
$show = $env:RUNSCRIPT_SHOW -eq '1'

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = "cmd.exe"
if ($show) {
    # A child console process inherits this watchdog's hidden console, so a
    # plain launch would never show a window. cmd's `start` uses
    # CREATE_NEW_CONSOLE, giving the command a real visible window; /wait
    # keeps our direct child alive so press-to-stop and the job object still
    # kill the whole tree.
    $psi.Arguments = '/d /s /c start "Run Script" /wait cmd /d /s /c "' + $env:RUNSCRIPT_CMD + '"'
} else {
    $psi.Arguments = '/d /s /c "' + $env:RUNSCRIPT_CMD + '"'
}
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$psi.RedirectStandardOutput = -not $show

$child = New-Object System.Diagnostics.Process
$child.StartInfo = $psi
if (-not $show) {
    $null = Register-ObjectEvent -InputObject $child -EventName OutputDataReceived -Action {
        if ($null -ne $EventArgs.Data) {
            [Console]::Out.WriteLine($EventArgs.Data)
            [Console]::Out.Flush()
        }
    }
}
$null = $child.Start()
$null = [JobKill]::Attach($child.Handle)
if (-not $show) { $child.BeginOutputReadLine() }

# Cheap parent liveness check: one handle up front, HasExited per tick —
# no process-table enumeration in the loop.
$parent = $null
try { $parent = [System.Diagnostics.Process]::GetProcessById($parentPid) } catch {}

while ($true) {
    if ($child.HasExited) { exit $child.ExitCode }
    if ($null -eq $parent -or $parent.HasExited) {
        taskkill /PID $child.Id /T /F 2>$null | Out-Null
        exit 1
    }
    Start-Sleep -Seconds 1
}

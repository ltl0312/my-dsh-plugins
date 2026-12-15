# probe-holders.ps1 - list processes that hold a file open (Restart Manager, no admin needed).
# Usage: powershell -File probe-holders.ps1 -Path "D:\...\app.asar"
param([Parameter(Mandatory = $true)][string]$Path)
$ErrorActionPreference = 'Continue'

if (-not ('RmTools' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class RmTools {
  [StructLayout(LayoutKind.Sequential)]
  public struct RM_UNIQUE_PROCESS {
    public int dwProcessId;
    public System.Runtime.InteropServices.ComTypes.FILETIME ProcessStartTime;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct RM_PROCESS_INFO {
    public RM_UNIQUE_PROCESS Process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)]
    public string strAppName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)]
    public string strServiceShortName;
    public int ApplicationType;
    public uint AppStatus;
    public uint TSSessionId;
    [MarshalAs(UnmanagedType.Bool)]
    public bool bRestartable;
  }

  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
  public static extern int RmStartSession(out uint pSessionHandle, int dwSessionFlags, string strSessionKey);

  [DllImport("rstrtmgr.dll")]
  public static extern int RmEndSession(uint pSessionHandle);

  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
  public static extern int RmRegisterResources(uint pSessionHandle, uint nFiles, string[] rgsFilenames,
    uint nApplications, RM_UNIQUE_PROCESS[] rgApplications, uint nServices, string[] rgsServiceNames);

  [DllImport("rstrtmgr.dll")]
  public static extern int RmGetList(uint dwSessionHandle, out uint pnProcInfoNeeded, ref uint pnProcInfo,
    [In, Out] RM_PROCESS_INFO[] rgAffectedApps, out uint lpdwRebootReasons);
}
'@
}

function Get-FileLockers([string]$file) {
  $key = [Guid]::NewGuid().ToString()
  $handle = 0
  $rc = [RmTools]::RmStartSession([ref]$handle, 0, $key)
  if ($rc -ne 0) { return @("RmStartSession failed: $rc") }
  try {
    $rc = [RmTools]::RmRegisterResources($handle, 1, @($file), 0, $null, 0, $null)
    if ($rc -ne 0) { return @("RmRegisterResources failed: $rc") }
    $needed = 0
    $count = 0
    $reasons = 0
    $rc = [RmTools]::RmGetList($handle, [ref]$needed, [ref]$count, $null, [ref]$reasons)
    if ($rc -eq 0 -and $needed -eq 0) { return @() }
    if ($rc -ne 234) { return @("RmGetList(1) rc=$rc needed=$needed") }
    $arr = New-Object 'RmTools+RM_PROCESS_INFO[]' $needed
    $count = $needed
    $rc = [RmTools]::RmGetList($handle, [ref]$needed, [ref]$count, $arr, [ref]$reasons)
    if ($rc -ne 0) { return @("RmGetList(2) rc=$rc") }
    $out = @()
    for ($i = 0; $i -lt $count; $i++) {
      $procId = $arr[$i].Process.dwProcessId
      $name = $arr[$i].strAppName
      $path = ''
      try { $path = (Get-Process -Id $procId -ErrorAction Stop).Path } catch { $path = '<no access>' }
      $out += ("pid=" + $procId + " name=" + $name + " path=" + $path)
    }
    return $out
  } finally {
    [void][RmTools]::RmEndSession($handle)
  }
}

$lockers = Get-FileLockers $Path
if ($lockers.Count -eq 0) { Write-Output "NO-OPENERS" }
else { $lockers | ForEach-Object { Write-Output ("LOCKER " + $_) } }

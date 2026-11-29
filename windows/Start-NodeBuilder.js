// allstarVCR Node Builder launcher, run by Windows Script Host (wscript.exe).
//
// wscript is a windowed program, so unlike starting powershell.exe directly from a shortcut, no blue
// console window flashes up. It asks for administrator access (writing SD cards needs it) and starts
// NodeBuilder.ps1 with PowerShell hidden; NodeBuilder.ps1 then shows its "Starting" window.
//
// Only one Node Builder at a time: if one is already open, it is brought to the front instead. A
// click while Windows is still asking for administrator access does nothing (no second prompt).
var sh = new ActiveXObject("WScript.Shell");
var fso = new ActiveXObject("Scripting.FileSystemObject");
var here = fso.GetParentFolderName(WScript.ScriptFullName);
var dataDir = sh.ExpandEnvironmentStrings("%LOCALAPPDATA%") + "\\allstarVCR";
var lockFile = dataDir + "\\nodebuilder.running"; // written by NodeBuilder.ps1: {"Pid":1234,...}
var launchFile = dataDir + "\\nodebuilder.launching"; // written here, just before asking for access

function readText(path) {
  try {
    var f = fso.OpenTextFile(path, 1);
    var t = f.AtEndOfStream ? "" : f.ReadAll();
    f.Close();
    return t;
  } catch (e) {
    return "";
  }
}

// Process ID of the Node Builder that is open (or starting), or 0.
function runningPid() {
  var m = /"Pid"\s*:\s*(\d+)/.exec(readText(lockFile));
  if (!m) return 0;
  var pid = Number(m[1]);
  if (!pid) return 0;
  try {
    var wmi = GetObject("winmgmts:{impersonationLevel=impersonate}!\\\\.\\root\\cimv2");
    var procs = new Enumerator(wmi.ExecQuery("SELECT Name FROM Win32_Process WHERE ProcessId = " + pid));
    for (; !procs.atEnd(); procs.moveNext()) {
      if (/^(powershell|pwsh)\.exe$/i.test(procs.item().Name)) return pid;
    }
  } catch (e) {}
  return 0;
}

// Seconds since this launcher last asked for administrator access (a large number if never).
function secondsSinceLaunch() {
  try {
    return (new Date().getTime() - new Date(fso.GetFile(launchFile).DateLastModified).getTime()) / 1000;
  } catch (e) {
    return 1e9;
  }
}

var pid = runningPid();
if (pid) {
  try {
    sh.AppActivate(pid);
  } catch (e) {}
  WScript.Quit(0);
}
// Clicked again while the administrator prompt is (probably) still open.
if (secondsSinceLaunch() < 20) WScript.Quit(0);

try {
  if (!fso.FolderExists(dataDir)) fso.CreateFolder(dataDir);
  fso.CreateTextFile(launchFile, true).Close();
} catch (e) {}

var script = here + "\\NodeBuilder.ps1";
if (!fso.FileExists(script)) {
  sh.Popup("NodeBuilder.ps1 was not found next to this launcher:\n" + here, 0, "allstarVCR Node Builder", 16);
  WScript.Quit(1);
}
var args = '-NoProfile -ExecutionPolicy Bypass -STA -WindowStyle Hidden -File "' + script + '"';
// "runas": Windows asks for administrator access. 0: PowerShell's own window starts hidden.
new ActiveXObject("Shell.Application").ShellExecute("powershell.exe", args, here, "runas", 0);

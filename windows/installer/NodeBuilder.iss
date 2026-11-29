; allstarVCR Node Builder installer (Inno Setup 6).
; Don't compile this directly: run windows\build-installer.ps1, which stages the files, signs them
; and passes the defines below.
;
;   StageDir     folder with NodeBuilder.ps1, Start-NodeBuilder.cmd, firstrun.sh.template,
;                allstarvcr-app.tar.gz, README.md, VERSION.txt, allstarvcr.ico
;   ImagerSetup  full path of the official Raspberry Pi Imager installer (imager_X.Y.Z.exe)
;   AppVersion   e.g. 1.0.0
;   AppPublisher name on the signing certificate
;   OutputDir    where the setup .exe is written
;   SIGN         defined when signing; the build script also passes /Sazsign=<signtool command>

#ifndef AppVersion
  #define AppVersion "1.0.0"
#endif
#ifndef AppPublisher
  #define AppPublisher "allstarVCR"
#endif
#define AppName "allstarVCR Node Builder"
#define ImagerSetupName ExtractFileName(ImagerSetup)
#define PS "{sys}\WindowsPowerShell\v1.0\powershell.exe"
; Single-quoted so the doubled "" reach the [Icons]/[Run] sections intact (Inno's escape for a quote).
#define PSArgs '-NoProfile -ExecutionPolicy Bypass -STA -WindowStyle Hidden -File ""{app}\NodeBuilder.ps1""'
; Shortcuts start the launcher with Windows Script Host: a windowed program, so no PowerShell console
; flashes up. It asks for administrator access and starts NodeBuilder.ps1 hidden (Start-NodeBuilder.js).
#define WS "{sys}\wscript.exe"
#define WSArgs '""{app}\Start-NodeBuilder.js""'

[Setup]
AppId={{8F3C2A71-5B4E-4D9A-9C61-2E7A0B5D41C3}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher={#AppPublisher}
AppPublisherURL=https://allstarvcr.com
AppSupportURL=https://allstarvcr.com
VersionInfoVersion={#AppVersion}
VersionInfoProductName={#AppName}
VersionInfoCompany={#AppPublisher}
DefaultDirName={autopf}\{#AppName}
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
PrivilegesRequired=admin
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
OutputDir={#OutputDir}
OutputBaseFilename=allstarVCR-NodeBuilder-Setup-{#AppVersion}
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
UninstallDisplayName={#AppName}
UninstallDisplayIcon={app}\allstarvcr.ico
SetupIconFile={#StageDir}\allstarvcr.ico
CloseApplications=yes
#ifdef SIGN
SignTool=azsign
SignedUninstaller=yes
#endif

[Tasks]
Name: "desktopicon"; Description: "Create a &desktop shortcut"; GroupDescription: "Shortcuts:"

[Files]
Source: "{#StageDir}\NodeBuilder.ps1";         DestDir: "{app}"; Flags: ignoreversion
Source: "{#StageDir}\Start-NodeBuilder.cmd";   DestDir: "{app}"; Flags: ignoreversion
Source: "{#StageDir}\Start-NodeBuilder.js";    DestDir: "{app}"; Flags: ignoreversion
Source: "{#StageDir}\firstrun.sh.template";    DestDir: "{app}"; Flags: ignoreversion
Source: "{#StageDir}\allstarvcr-app.tar.gz";   DestDir: "{app}"; Flags: ignoreversion
Source: "{#StageDir}\README.md";               DestDir: "{app}"; Flags: ignoreversion
Source: "{#StageDir}\VERSION.txt";             DestDir: "{app}"; Flags: ignoreversion
Source: "{#StageDir}\allstarvcr.ico";          DestDir: "{app}"; Flags: ignoreversion
; Official, Raspberry Pi-signed Imager installer. Only unpacked when Imager 2.0+ isn't already installed.
Source: "{#ImagerSetup}"; DestDir: "{tmp}"; Flags: deleteafterinstall; Check: NeedImager

[Icons]
Name: "{group}\{#AppName}"; Filename: "{#WS}"; Parameters: "{#WSArgs}"; WorkingDir: "{app}"; \
  IconFilename: "{app}\allstarvcr.ico"; AppUserModelID: "allstarVCR.NodeBuilder"; Flags: runminimized; Comment: "Make an AllStarLink 3 + allstarVCR SD card"
Name: "{group}\Node Builder instructions"; Filename: "{sys}\notepad.exe"; Parameters: """{app}\README.md"""
Name: "{group}\Uninstall {#AppName}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#AppName}"; Filename: "{#WS}"; Parameters: "{#WSArgs}"; WorkingDir: "{app}"; \
  IconFilename: "{app}\allstarvcr.ico"; AppUserModelID: "allstarVCR.NodeBuilder"; Flags: runminimized; Tasks: desktopicon

[Messages]
; Finish page: PowerShell and Windows Forms load slowly, so say so before people click twice.
FinishedLabel=Setup has finished installing [name].%n%nThe Node Builder can take up to a minute to open, longest the first time. A small "Starting the allstarVCR Node Builder" window shows while it loads. Click once and wait: starting it again just brings the open one to the front.

[Run]
Filename: "{tmp}\{#ImagerSetupName}"; Parameters: "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-"; \
  StatusMsg: "Installing Raspberry Pi Imager..."; Check: NeedImager; Flags: waituntilterminated
Filename: "{#PS}"; Parameters: "{#PSArgs}"; WorkingDir: "{app}"; Description: "Start the Node Builder now (it can take up to a minute to open)"; \
  Flags: postinstall nowait skipifsilent runhidden

[Code]
function FindImager(): String;
var
  Candidates: array of String;
  I: Integer;
begin
  Result := '';
  SetArrayLength(Candidates, 4);
  Candidates[0] := ExpandConstant('{commonpf64}\Raspberry Pi Ltd\Imager\rpi-imager.exe');
  Candidates[1] := ExpandConstant('{commonpf64}\Raspberry Pi Imager\rpi-imager.exe');
  Candidates[2] := ExpandConstant('{commonpf32}\Raspberry Pi Imager\rpi-imager.exe');
  Candidates[3] := ExpandConstant('{commonpf32}\Raspberry Pi Ltd\Imager\rpi-imager.exe');
  for I := 0 to GetArrayLength(Candidates) - 1 do
    if FileExists(Candidates[I]) then begin
      Result := Candidates[I];
      Exit;
    end;
end;

// True when Raspberry Pi Imager 2.0 or newer is missing; the bundled installer then runs.
function NeedImager(): Boolean;
var
  Path: String;
  MS, LS: Cardinal;
begin
  Path := FindImager();
  if Path = '' then
    Result := True
  else if GetVersionNumbers(Path, MS, LS) then
    Result := (MS shr 16) < 2
  else
    Result := False;
end;

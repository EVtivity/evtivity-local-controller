; The Windows installer of the EVtivity Local Controller (packaging/windows/build.sh fills the
; defines). NSIS, zlib compression: free for every use, no agreement.
;
; Silent: evtivity-lc-<version>-setup-<arch>.exe /S [/CSMS=<address> /CODE=<setup code>]
;   [/PORT=<port of the stations>] [/NOSETUP]
;   The environment variable LC_SETUP_CODE takes the place of /CODE.
; A controller that is set up keeps its settings; the options are for a first installation.
; Exit codes: 0 done; 1 not for this computer, or cancelled; 2 the installation failed; 3 installed,
; but the setup did not finish. With 2 and 3 setup.log in the installation folder says why.
Unicode true
ManifestDPIAware true
ManifestSupportedOS Win10
SetCompressor /SOLID zlib
RequestExecutionLevel admin

!include MUI2.nsh
!include LogicLib.nsh
!include WinVer.nsh
!include x64.nsh
!include FileFunc.nsh
!include TextFunc.nsh
!include "${HERE}/options.nsh"

!define PRODUCT "EVtivity Local Controller"
!define PUBLISHER "EVtivity"
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\EvtivityLocalController"
!define ADMIN_URL "https://localhost:9443/"
; The command line without the .cmd file: cmd.exe drops the outer quotes of a command that has more.
!define CLI '"$INSTDIR\package\node\node.exe" --use-system-ca "$INSTDIR\package\app\dist\native\cli.js"'

Name "${PRODUCT}"
OutFile "${OUTFILE}"
InstallDir "$PROGRAMFILES64\EVtivity\Local Controller"
BrandingText "${PRODUCT} ${VERSION}"
Icon "${BRANDING}/installer.ico"
UninstallIcon "${BRANDING}/installer.ico"

VIProductVersion "${VERSION4}"
VIFileVersion "${VERSION4}"
VIAddVersionKey ProductName "${PRODUCT}"
VIAddVersionKey ProductVersion "${VERSION}"
VIAddVersionKey FileVersion "${VERSION}"
VIAddVersionKey FileDescription "${PRODUCT} Setup"
VIAddVersionKey CompanyName "${PUBLISHER}"
VIAddVersionKey LegalCopyright "(c) 2026-2027 EVtivity. Business Source License 1.1"

!define MUI_ICON "${BRANDING}/installer.ico"
!define MUI_UNICON "${BRANDING}/installer.ico"
!define MUI_HEADERIMAGE
!define MUI_HEADERIMAGE_RIGHT
!define MUI_HEADERIMAGE_BITMAP "${BRANDING}/windows-header.bmp"
!define MUI_HEADERIMAGE_BITMAP_STRETCH AspectFitHeight
!define MUI_WELCOMEFINISHPAGE_BITMAP "${BRANDING}/windows-welcome.bmp"
!define MUI_WELCOMEFINISHPAGE_BITMAP_STRETCH AspectFitHeight
!define MUI_ABORTWARNING
!define MUI_WELCOMEPAGE_TITLE "${PRODUCT} ${VERSION}"
!define MUI_WELCOMEPAGE_TEXT "The Local Controller runs on this computer between the charging stations of a site and their CSMS. It relays OCPP, and keeps charging going while the CSMS cannot be reached.$\r$\n$\r$\nA controller that is set up keeps its settings, stations and data. It switches to this version when no station charges.$\r$\n$\r$\nThe controller collects no usage data for EVtivity. It sends data only to your charging stations and to the CSMS that you choose. Updates come from GitHub or your mirror, and station firmware from the address your CSMS names. These servers see your IP address."
!define MUI_PAGE_CUSTOMFUNCTION_SHOW ShowCopyright
!define MUI_FINISHPAGE_TITLE "The Local Controller is installed"
!define MUI_FINISHPAGE_TEXT "$Finish"
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_TEXT "Open the admin page in the browser"
!define MUI_FINISHPAGE_RUN_FUNCTION OpenAdminPage

Var Configured
Var Mode
Var Csms
Var Code
Var Port
Var Setup
Var Finish
Var Result
Var State
Var Updater

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_LICENSE "${LICENSE}"
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

; At the foot of the first page: the text above it has room for 16 lines.
Function ShowCopyright
  ${NSD_CreateLabel} 120u 176u 195u 16u "${U+00A9} 2026-2027 EVtivity. Business Source License 1.1"
  Pop $0
  SetCtlColors $0 "${MUI_TEXTCOLOR}" "${MUI_BGCOLOR}"
FunctionEnd

; Runs a command without a window, its output in the log; $Result holds the exit code.
!macro Run COMMAND
  nsExec::ExecToLog '${COMMAND}'
  Pop $Result
!macroend

; The service program, WinSW, under the name of the service. One that runs is moved aside first.
!macro ServiceProgram ID
  ${If} ${FileExists} "$INSTDIR\service\${ID}.exe"
    Rename "$INSTDIR\service\${ID}.exe" "$INSTDIR\service\old-${ID}-$9.exe"
  ${EndIf}
  File "/oname=${ID}.exe" "${WINSW}"
!macroend

; The account of a service, its own one without a password. Without it the service has every right.
!macro Account ID
  !insertmacro Run '"$SYSDIR\sc.exe" config ${ID} obj= "NT SERVICE\${ID}"'
!macroend

; Makes the service once. It gets its account every time: an installation that was interrupted before
; that leaves a service with every right.
!macro Service ID
  !insertmacro Run '"$SYSDIR\sc.exe" query ${ID}'
  StrCpy $1 $Result
  ${If} $1 != 0
    !insertmacro Run '"$INSTDIR\service\${ID}.exe" install'
  ${EndIf}
  !insertmacro Account ${ID}
  ${If} $Result == 0
    !insertmacro Run '"$SYSDIR\sc.exe" failureflag ${ID} 1'
  ${EndIf}
  ${If} $Result != 0
    ; The next installation makes a new one anew. One that was there may run, and stays.
    ${If} $1 != 0
      !insertmacro Run '"$SYSDIR\sc.exe" delete ${ID}'
    ${EndIf}
    StrCpy $Finish "The service ${ID} could not be made, or not get its account."
    FileOpen $0 "$INSTDIR\setup.log" a
    FileSeek $0 0 END
    FileWrite $0 "$Finish$\r$\n"
    FileClose $0
    Call Fail
  ${EndIf}
!macroend

Function .onInit
  SetRegView 64
  SetShellVarContext all
  ; Windows 11, Windows Server 2022 and newer.
  ${IfNot} ${AtLeastBuild} 20348
    MessageBox MB_ICONSTOP "${PRODUCT} needs Windows 11, or Windows Server 2022 or newer." /SD IDOK
    SetErrorLevel 1
    Quit
  ${EndIf}
  !if "${ARCH}" == "arm64"
    ${IfNot} ${IsNativeARM64}
  !else
    ${IfNot} ${IsNativeAMD64}
  !endif
    MessageBox MB_ICONSTOP "This installer is for ${ARCH} computers. Download the one for this computer." /SD IDOK
    SetErrorLevel 1
    Quit
  ${EndIf}
  ; The services, the rights and the command line know one place.
  ${If} $INSTDIR != "$PROGRAMFILES64\EVtivity\Local Controller"
    MessageBox MB_ICONSTOP "${PRODUCT} installs only to $PROGRAMFILES64\EVtivity\Local Controller. Run the installer without /D=." /SD IDOK
    SetErrorLevel 1
    Quit
  ${EndIf}
  ; An x86 program sees System32 through a redirection; icacls, sc and netsh are the real ones.
  ${DisableX64FSRedirection}

  ReadEnvStr $State ProgramData
  StrCpy $State "$State\EVtivity\Local Controller"
  StrCpy $Mode universal
  StrCpy $Setup yes
  ${GetParameters} $0
  ClearErrors
  ${Option} "$0" "/CSMS=" $Csms
  ${IfNot} ${Errors}
    StrCpy $Mode evtivity
  ${EndIf}
  ClearErrors
  ${Option} "$0" "/CODE=" $Code
  ${Option} "$0" "/PORT=" $Port
  ClearErrors
  ${Option} "$0" "/NOSETUP" $1
  ${IfNot} ${Errors}
    StrCpy $Setup no
  ${EndIf}
  ClearErrors
FunctionEnd

; The browser of the person at the computer, not one with the rights of the installer: Explorer opens
; it. The part after # never leaves the browser; the page puts the code into its field.
Function OpenAdminPage
  StrCpy $Code ""
  ClearErrors
  FileOpen $0 "$State\data\admin-first-run-code" r
  ${IfNot} ${Errors}
    FileRead $0 $Code
    FileClose $0
    ${TrimNewLines} $Code $Code
  ${EndIf}
  ${If} $Code == ""
    Exec '"$WINDIR\explorer.exe" "${ADMIN_URL}"'
  ${Else}
    Exec '"$WINDIR\explorer.exe" "${ADMIN_URL}#code=$Code"'
  ${EndIf}
FunctionEnd

; $Finish in the details, and for a silent installation, which shows no page, to whoever started it.
Function SayFinish
  DetailPrint "$Finish"
  ${If} ${Silent}
    System::Call 'kernel32::GetStdHandle(i -11) p .r1'
    ${If} $1 P= 0
      System::Call 'kernel32::AttachConsole(i -1)'
      System::Call 'kernel32::GetStdHandle(i -11) p .r1'
    ${EndIf}
    FileWrite $1 "$\r$\n$Finish$\r$\n"
  ${EndIf}
FunctionEnd

; Ends an installation that failed; the reason is in setup.log. The updater that ran goes on.
Function Fail
  StrCpy $Finish "The installation stopped. The reason is in the file $INSTDIR\setup.log."
  Call SayFinish
  ${If} $Updater == 0
    !insertmacro Account EvtivityLcUpdater
    ${If} $Result == 0
      !insertmacro Run '"$SYSDIR\net.exe" start EvtivityLcUpdater'
    ${EndIf}
  ${EndIf}
  SetErrorLevel 2
  Abort
FunctionEnd

Section Install
  ; The updater of the old version ends; the controller goes on and is never stopped here.
  !insertmacro Run '"$SYSDIR\net.exe" stop EvtivityLcUpdater'
  StrCpy $Updater $Result

  ; Windows does not replace a program that runs, but renames it. The leftovers of the last upgrade
  ; are free by now, or go at the next one.
  Delete "$INSTDIR\package\node\old-*.exe"
  Delete "$INSTDIR\service\old-*.exe"
  System::Call 'kernel32::GetTickCount() i .r9'
  Rename "$INSTDIR\package\node\node.exe" "$INSTDIR\package\node\old-$9.exe"
  RMDir /r "$INSTDIR\package\app"

  SetOutPath "$INSTDIR\package"
  File /r "${PAYLOAD}/*"
  SetOutPath "$INSTDIR\bin"
  File "${HERE}/evtivity-lc.cmd"
  File "${HERE}/state-folders.ps1"
  SetOutPath "$INSTDIR\keys"
  File "/oname=release-keys.json" "${KEYS}"
  SetOutPath "$INSTDIR"
  File "/oname=icon.ico" "${BRANDING}/installer.ico"
  File "/oname=LICENSE.txt" "${LICENSE}"
  SetOutPath "$INSTDIR\service"
  File "${WORK}/EvtivityLc.xml"
  File "${WORK}/EvtivityLcUpdater.xml"
  !insertmacro ServiceProgram EvtivityLc
  !insertmacro ServiceProgram EvtivityLcUpdater
  SetOutPath "$INSTDIR"

  ; Every user may make folders below ProgramData: refuses ones that are not the administrators',
  ; closes the rest and makes the missing ones (state-folders.ps1). Nothing before this reads or writes there.
  !insertmacro Run '${CLI} updater secure-folders'
  ${If} $Result != 0
    Call Fail
  ${EndIf}
  StrCpy $Configured no
  ${If} ${FileExists} "$State\config\bootstrap.json"
    StrCpy $Configured yes
  ${EndIf}

  !insertmacro Service EvtivityLc
  !insertmacro Service EvtivityLcUpdater

  ; Opens the ports of a controller that is set up (setup does it for a new one), then makes this
  ; version ready. secure-folders has just done the folders.
  !insertmacro Run '${CLI} updater stage-package --from-installer'
  ${If} $Result != 0
    Call Fail
  ${EndIf}

  WriteUninstaller "$INSTDIR\uninstall.exe"
  WriteRegStr HKLM "${UNINSTALL_KEY}" DisplayName "${PRODUCT}"
  WriteRegStr HKLM "${UNINSTALL_KEY}" DisplayVersion "${VERSION}"
  WriteRegStr HKLM "${UNINSTALL_KEY}" Publisher "${PUBLISHER}"
  WriteRegStr HKLM "${UNINSTALL_KEY}" DisplayIcon "$INSTDIR\icon.ico"
  WriteRegStr HKLM "${UNINSTALL_KEY}" InstallLocation "$INSTDIR"
  WriteRegStr HKLM "${UNINSTALL_KEY}" URLInfoAbout "https://www.evtivity.com"
  WriteRegStr HKLM "${UNINSTALL_KEY}" UninstallString '"$INSTDIR\uninstall.exe"'
  WriteRegStr HKLM "${UNINSTALL_KEY}" QuietUninstallString '"$INSTDIR\uninstall.exe" /S'
  WriteRegDWORD HKLM "${UNINSTALL_KEY}" NoModify 1
  WriteRegDWORD HKLM "${UNINSTALL_KEY}" NoRepair 1
  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  WriteRegDWORD HKLM "${UNINSTALL_KEY}" EstimatedSize $0
  ; An address with an icon: no program of its own.
  CreateDirectory "$SMPROGRAMS\EVtivity"
  WriteINIStr "$SMPROGRAMS\EVtivity\${PRODUCT}.url" InternetShortcut URL "${ADMIN_URL}"
  WriteINIStr "$SMPROGRAMS\EVtivity\${PRODUCT}.url" InternetShortcut IconFile "$INSTDIR\icon.ico"
  WriteINIStr "$SMPROGRAMS\EVtivity\${PRODUCT}.url" InternetShortcut IconIndex 0

  ${If} $Configured == yes
    !insertmacro Run '"$SYSDIR\net.exe" start EvtivityLcUpdater'
    !insertmacro Run '"$SYSDIR\net.exe" start EvtivityLc'
    StrCpy $Finish "The settings are unchanged. The controller switches to version ${VERSION} when no station charges."
    Return
  ${EndIf}
  StrCpy $Finish "Set the controller up in a command prompt run as administrator:$\r$\n$\r$\n$\"$INSTDIR\bin\evtivity-lc.cmd$\" setup"
  ${If} $Setup == no
    Return
  ${EndIf}
  StrCpy $0 "--log"
  ${If} $Port != ""
    StrCpy $0 '$0 --station-port "$Port"'
  ${EndIf}
  ${If} $Mode == evtivity
    ; In the environment: other users can read the arguments of a program.
    ${If} $Code != ""
      StrCpy $1 $Code
      System::Call 'kernel32::SetEnvironmentVariable(t "LC_SETUP_CODE", t r1)'
    ${EndIf}
    !insertmacro Run '${CLI} setup $0 --csms "$Csms"'
    System::Call 'kernel32::SetEnvironmentVariable(t "LC_SETUP_CODE", p 0)'
    ${If} $Result == 0
      StrCpy $Finish "The controller has its settings from the CSMS and connects to it. The controller page of the CSMS shows it online."
      Return
    ${EndIf}
  ${Else}
    !insertmacro Run '${CLI} setup $0'
    ${If} $Result == 0
      StrCpy $Finish "The admin page guides you through the setup: the admin password, your CSMS and the stations.$\r$\n$\r$\nThe browser warns about the certificate of the page. That is expected: this computer made it. Continue to the page."
      Return
    ${EndIf}
  ${EndIf}
  ; The files stay: the setup can run again.
  StrCpy $Finish "The setup did not finish. The reason is in the file $INSTDIR\setup.log. Run it again in a command prompt run as administrator:$\r$\n$\r$\n$\"$INSTDIR\bin\evtivity-lc.cmd$\" setup"
  Call SayFinish
  SetErrorLevel 3
SectionEnd

Function un.onInit
  SetRegView 64
  SetShellVarContext all
  ${DisableX64FSRedirection}
  ReadEnvStr $State ProgramData
  StrCpy $State "$State\EVtivity\Local Controller"
FunctionEnd

; Keeps the settings and data; /PURGE removes them too.
Section Uninstall
  !insertmacro Run '"$SYSDIR\net.exe" stop EvtivityLcUpdater'
  !insertmacro Run '"$SYSDIR\net.exe" stop EvtivityLc'
  !insertmacro Run '"$INSTDIR\service\EvtivityLc.exe" uninstall'
  !insertmacro Run '"$INSTDIR\service\EvtivityLcUpdater.exe" uninstall'
  !insertmacro Run '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="${PRODUCT} (stations)"'
  !insertmacro Run '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="${PRODUCT} (admin page)"'
  RMDir /r "$INSTDIR"
  RMDir "$PROGRAMFILES64\EVtivity"
  Delete "$SMPROGRAMS\EVtivity\${PRODUCT}.url"
  RMDir "$SMPROGRAMS\EVtivity"
  DeleteRegKey HKLM "${UNINSTALL_KEY}"
  ; The service program made these for the Windows event log.
  DeleteRegKey HKLM "SYSTEM\CurrentControlSet\Services\EventLog\Application\EvtivityLc"
  DeleteRegKey HKLM "SYSTEM\CurrentControlSet\Services\EventLog\Application\EvtivityLcUpdater"
  ${GetParameters} $0
  ClearErrors
  ${GetOptions} $0 "/PURGE" $1
  ${IfNot} ${Errors}
    RMDir /r "$State"
    ; The folder above, when nothing else of EVtivity is in it.
    ReadEnvStr $0 ProgramData
    RMDir "$0\EVtivity"
    ; What state-folders.ps1 wrote down; it stays as long as the folders do.
    DeleteRegKey HKLM "Software\EVtivity\Local Controller"
    DeleteRegKey /ifempty HKLM "Software\EVtivity"
  ${EndIf}
SectionEnd

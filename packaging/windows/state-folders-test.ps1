# Copyright (c) 2026-2027 EVtivity. All rights reserved.
# SPDX-License-Identifier: BUSL-1.1

# Tests state-folders.ps1 on throwaway folders below ProgramData, as administrator. It never touches
# the folders of a controller. Prints PASS or FAIL for each case; ends with 1 when one failed.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File state-folders-test.ps1
$ErrorActionPreference = 'Stop'
$script = Join-Path $PSScriptRoot 'state-folders.ps1'
$area = Join-Path $env:ProgramData ('lc-test-' + [guid]::NewGuid().ToString('N'))
# TrustedInstaller stands for the controller, another service for the updater.
$controller = 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'
$updater = 'S-1-5-80-1-2-3-4-5'
$users = [Security.Principal.SecurityIdentifier]'S-1-5-32-545'
$failed = 0
Set-Location $env:SystemRoot

function New-Case { $script:n++; $script:vendor = "$area\$n\EVtivity"; $script:state = "$vendor\Local Controller"
  $script:record = "Software\lc-test\$([guid]::NewGuid().ToString('N'))"; $script:service = 'SYSTEM\CurrentControlSet\Services\lc-test-none'
  [void][IO.Directory]::CreateDirectory("$area\$n") }
function Run { (& $script -State $state -Controller $controller -Updater $updater -Record $record -Service $service) -join "`n" }
function Recorded { (Get-ItemProperty -LiteralPath "HKLM:\$record" -ErrorAction SilentlyContinue).FoldersSecured }
function Sddl($path) { if (-not (Test-Path -LiteralPath $path)) { return 'missing' }; (Get-Acl -LiteralPath $path).GetSecurityDescriptorSddlForm('Owner,Access') }
function Set-Owner($path, $sid) {
  $acl = Get-Acl -LiteralPath $path; $acl.SetOwner([Security.Principal.SecurityIdentifier]$sid); Set-Acl -LiteralPath $path $acl }
function Check($what, $ok, $detail) {
  if ($ok) { "PASS $what" } else { $script:failed++; "FAIL $what $detail" } }

$sidC = $controller; $sidU = $updater
$closed = '(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)'
$wanted = [ordered]@{
  '' = "D:P$closed"
  '\config' = "D:P$closed(A;OICI;0x1200a9;;;$sidC)(A;OICI;0x1200a9;;;$sidU)"
  '\data' = "D:P$closed(A;OICI;0x1301bf;;;$sidC)"
  '\updater' = "D:P$closed(A;OICI;0x1301bf;;;$sidU)(A;OICI;0x1200a9;;;$sidC)"
  '\updates' = "D:P$closed(A;OICI;0x1301bf;;;$sidC)(A;OICI;0x1301bf;;;$sidU)"
  '\logs' = "D:P$closed(A;OICI;0x1301bf;;;$sidC)(A;OICI;0x1301bf;;;$sidU)"
}
# Compared entry by entry as bytes: the names of known accounts differ in the text, and the order.
function Entries($sddl) {
  $acl = (New-Object Security.AccessControl.RawSecurityDescriptor $sddl).DiscretionaryAcl
  $all = foreach ($ace in $acl) { $b = New-Object byte[] $ace.BinaryLength; $ace.GetBinaryForm($b, 0); [Convert]::ToBase64String($b) }
  ($all | Sort-Object) -join ' '
}
function Same($path, $dacl) {
  if (-not (Test-Path -LiteralPath $path)) { return $false }
  $acl = Get-Acl -LiteralPath $path
  (Entries $acl.GetSecurityDescriptorSddlForm('Access')) -eq (Entries $dacl) -and
    $acl.AreAccessRulesProtected -eq $dacl.StartsWith('D:P')
}
function Check-Rights($what) {
  Check "$what`: rights of the outer folder" (Same $vendor "D:P$closed(A;OICI;0x1200a9;;;BU)") (Sddl $vendor)
  foreach ($name in $wanted.Keys) { Check "$what`: rights of Local Controller$name" (Same "$state$name" $wanted[$name]) (Sddl "$state$name") }
}

try {
  New-Case
  $out = Run
  Check 'missing folders are made' ($out -eq 'DONE') $out
  Check-Rights 'missing folders'
  Check 'the administrators own them' ((Sddl $state).StartsWith('O:BA') -and (Sddl "$state\config").StartsWith('O:BA')) (Sddl $state)

  # A controller that is set up: files of the administrators and of both services, one deep down.
  [IO.File]::WriteAllText("$state\config\bootstrap.json", 'settings')
  [IO.File]::WriteAllText("$state\data\lc.db", 'store'); Set-Owner "$state\data\lc.db" $controller
  $deep = "$state\updater\releases\1.2.3\app\" + (('m' * 60 + '\') * 4) + 'x'
  [void][IO.Directory]::CreateDirectory("\\?\$deep"); [IO.File]::WriteAllText("\\?\$deep\file.js", 'js')
  $kept = Sddl "$state\data\lc.db"
  # What 0.1.57-beta.3 left: the outer folder with the rights of ProgramData, another order inside.
  icacls $vendor /reset /Q | Out-Null
  icacls $state /inheritance:r /grant:r '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' /Q | Out-Null
  $open = [IO.File]::Open("$state\data\lc.db", 'Open', 'ReadWrite', 'ReadWrite')
  $out = Run
  $open.Dispose()
  Check 'a controller that is set up is taken' ($out -eq 'DONE') $out
  Check-Rights 'a set up controller'
  Check 'its files are unchanged' ([IO.File]::ReadAllText("$state\config\bootstrap.json") -eq 'settings' -and [IO.File]::ReadAllText("$state\data\lc.db") -eq 'store') ''
  Check 'the service keeps its file' ((Sddl "$state\data\lc.db") -eq $kept) (Sddl "$state\data\lc.db")

  # An entry somebody put into the lists earlier.
  foreach ($path in $vendor, $state, "$state\config", "$state\config\bootstrap.json") { icacls $path /grant '*S-1-5-32-545:F' /Q | Out-Null }
  $out = Run
  Check 'foreign entries: taken' ($out -eq 'DONE') $out
  Check-Rights 'foreign entries'
  Check 'foreign entries: gone from the files' (Same "$state\config\bootstrap.json" "D:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;0x1200a9;;;$sidC)(A;ID;0x1200a9;;;$sidU)") (Sddl "$state\config\bootstrap.json")

  # Wrong owners, from the outside in.
  foreach ($path in '', '\Local Controller', '\Local Controller\config', '\Local Controller\config\bootstrap.json') {
    New-Case
    [void][IO.Directory]::CreateDirectory("$state\config"); [IO.File]::WriteAllText("$state\config\bootstrap.json", 'planted')
    Set-Owner "$vendor$path" $users
    $before = Sddl "$vendor$path"
    $out = Run
    Check "wrong owner of EVtivity$path" ($out -eq "REFUSED $vendor$path|does not belong to the administrators") $out
    Check "wrong owner of EVtivity$path`: unchanged" ($path -like '*bootstrap.json' -or $path -like '*config' -or (Sddl "$vendor$path") -eq $before) ''
    Check "wrong owner of EVtivity$path`: nothing made" (-not (Test-Path "$state\data")) ''
  }
  # The outer folders are never those of a service.
  New-Case
  [void][IO.Directory]::CreateDirectory("$state\config"); Set-Owner $state $controller
  $out = Run
  Check 'a service does not own Local Controller' ($out -like 'REFUSED *does not belong*') $out

  # An ordinary user was there before the first installation: refused on every run, also after the
  # first one closed the folder, and a planted bootstrap.json does not change the advice.
  New-Case
  [void][IO.Directory]::CreateDirectory("$state\config"); [IO.File]::WriteAllText("$state\config\bootstrap.json", 'planted')
  Set-Owner "$state\config\bootstrap.json" $users
  foreach ($run in 1..3) {
    $out = Run
    Check "a planted file, run $run" ($out -eq "REFUSED $state\config\bootstrap.json|does not belong to the administrators") $out
    Check "a planted file, run $run`: nothing written down" ($null -eq (Recorded)) (Recorded)
  }
  $service = 'SYSTEM\CurrentControlSet\Services\EventLog'
  $out = Run
  Check 'a planted file where the service exists: keep' ($out -eq "KEEP`nREFUSED $state\config\bootstrap.json|does not belong to the administrators") $out
  # An administrator removes it.
  [IO.File]::Delete("$state\config\bootstrap.json")
  $out = Run
  Check 'a planted file is gone: done and written down' ($out -eq 'DONE' -and (Recorded) -eq 1) $out

  # A controller that was installed before, with files of a person, a link and a hard link: refused on
  # every run and nothing inside changes; a file is taken after the command of the message.
  New-Case
  [void](Run)
  Check 'a done run is written down' ((Recorded) -eq 1) (Recorded)
  [void][IO.Directory]::CreateDirectory("$state\data\deep")
  foreach ($path in "$state\config\bootstrap.json", "$state\data\deep\f", "$state\data\deep") {
    if (-not (Test-Path $path)) { [IO.File]::WriteAllText($path, 'mine') }
    Set-Owner $path $users
    $before = Sddl $path
    foreach ($run in 1..2) {
      $out = Run
      Check "installed before, $path, run $run" ($out -eq "KEEP`nREFUSED $path|does not belong to the administrators") $out
    }
    Check "installed before, $path`: unchanged" ((Sddl $path) -eq $before) (Sddl $path)
    cmd /c "icacls `"$path`" /setowner *S-1-5-32-544" | Out-Null
    $out = Run
    Check "installed before, $path`: taken after the command" ($out -eq 'DONE' -and (Sddl $path).StartsWith('O:BA')) $out
  }
  Check 'installed before: the file is unchanged' ([IO.File]::ReadAllText("$state\config\bootstrap.json") -eq 'mine') ''
  [void][IO.Directory]::CreateDirectory("$area\$n\target")
  cmd /c mklink /J "$state\data\link" "$area\$n\target" | Out-Null
  $out = Run
  Check 'installed before: a link' ($out -eq "KEEP`nREFUSED $state\data\link|is a link to another place") $out
  [IO.Directory]::Delete("$state\data\link")
  [IO.File]::WriteAllText("$area\$n\other", 'x')
  cmd /c mklink /H "$state\data\same" "$area\$n\other" | Out-Null
  $out = Run
  Check 'installed before: a file that is also another one' ($out -eq "KEEP`nREFUSED $state\data\same|is the same file as another one") $out

  # A running controller makes and deletes folders of its own meanwhile.
  New-Case
  [void](Run)
  $busy = Start-Job -ArgumentList "$state\data" { param($data)
    while ($true) { foreach ($i in 1..40) { [void][IO.Directory]::CreateDirectory("$data\s$i\a"); [IO.File]::WriteAllText("$data\s$i\a\f", 'x') }
      foreach ($i in 1..40) { [IO.Directory]::Delete("$data\s$i", $true) } } }
  while (-not (Test-Path "$state\data\s1")) { Start-Sleep -Milliseconds 50 }
  $bad = @(1..40 | ForEach-Object { Run } | Where-Object { $_ -ne 'DONE' })
  Stop-Job $busy; Remove-Job $busy -Force
  Check 'folders that vanish meanwhile' ($bad.Count -eq 0) ($bad | Select-Object -First 1)

  # Links, in place of each folder and inside.
  foreach ($path in '', '\Local Controller', '\Local Controller\logs', '\Local Controller\data\deep\link') {
    New-Case
    $target = "$area\$n\target"; [void][IO.Directory]::CreateDirectory("$target\inside"); [IO.File]::WriteAllText("$target\inside\f", 'x')
    [void][IO.Directory]::CreateDirectory((Split-Path "$vendor$path"))
    cmd /c mklink /J "$vendor$path" "$target" | Out-Null
    $before = (Sddl $target), (Sddl "$target\inside"), (Sddl "$target\inside\f") -join ' '
    $out = Run
    Check "a link at EVtivity$path" ($out -eq "REFUSED $vendor$path|is a link to another place") $out
    $after = (Sddl $target), (Sddl "$target\inside"), (Sddl "$target\inside\f") -join ' '
    Check "a link at EVtivity$path`: its target is unchanged" ($after -eq $before -and @(Get-ChildItem $target).Count -eq 1) $after
  }

  # An empty folder is made anew: a handle opened before cannot turn it into a link afterwards.
  New-Case
  [void][IO.Directory]::CreateDirectory($vendor)
  $made = [IO.Directory]::GetCreationTimeUtc($vendor); Start-Sleep -Milliseconds 50
  [IO.Directory]::SetCreationTimeUtc($vendor, [DateTime]'2020-01-01')
  $out = Run
  Check 'an empty folder with open rights is made anew' ($out -eq 'DONE' -and [IO.Directory]::GetCreationTimeUtc($vendor).Year -ne 2020) $out
  Check-Rights 'an empty folder'

  New-Case
  [void][IO.Directory]::CreateDirectory("$state\config"); [IO.File]::WriteAllText("$area\$n\other", 'x')
  cmd /c mklink /H "$state\config\store.p8" "$area\$n\other" | Out-Null
  $out = Run
  Check 'a file that is also another one' ($out -eq "REFUSED $state\config\store.p8|is the same file as another one") $out

  New-Case
  [IO.File]::WriteAllText($vendor, 'x')
  $out = try { Run } catch { "ERROR $_" }
  Check 'a file in place of the folder' ($out -like 'FAILED *' -and $out -notlike "*`n*") $out
} finally {
  # Links first, by themselves; then the rest.
  Get-ChildItem $area -Recurse -Force -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint } | ForEach-Object { [IO.Directory]::Delete($_.FullName) }
  cmd /c rmdir /s /q "\\?\$area"
  Remove-Item 'HKLM:\Software\lc-test' -Recurse -ErrorAction SilentlyContinue
}
if ($failed -gt 0) { "$failed failed"; exit 1 }
'all passed'

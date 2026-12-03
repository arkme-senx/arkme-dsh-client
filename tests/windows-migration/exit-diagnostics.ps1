$ErrorActionPreference='Stop'
. "$PSScriptRoot\..\..\build\windows-migration.ps1" -Action Library
function Assert-True($value,$message){if(!$value){throw $message}}
$app=[pscustomobject]@{Name='jotmo.exe';ProcessId=123;ExecutablePath='C:\private-root\jotmo.exe'}
$script:line='';$script:requested=0
$saveDiagnostic=${function:Save-InstallerDiagnostic}
$original=New-Object ComponentModel.Win32Exception 31
$created=[DateTime]::UtcNow.AddSeconds(-2)
$original.Data['JiwoNativeApi']='QueryFullProcessImageName'
$original.Data['JiwoExitVerified']=$true
$original.Data['JiwoExited']=$false
$original.Data['JiwoCreationTicks']=$created.Ticks
$candidate=[pscustomobject]@{Name='jotmo.exe';ProcessId=456;ParentProcessId=123;CreationDate=$created;ExecutablePath='C:\private-root\jotmo.exe';CommandLine='private-command-token'}
$failed=$false
try {
 Invoke-MigrationExit { @($app) } {$true} {$script:requested++} {
  try {throw $original} catch {$script:line=(Write-MigrationProcessDiagnostic $_ 456 17 'jotmo.exe' $true $candidate @('C:\private-root') 6>&1 | Out-String -Width 8192)}
  throw $original
 }
} catch {$failed=$true;Assert-True ([object]::ReferenceEquals($_.Exception.GetBaseException(),$original)) 'Logging replaced original exception'}
Assert-True ($failed -and $script:requested -eq 1) 'Failure or request count changed'
$d=($script:line.Trim() -replace '^\[installer-process\] ','') | ConvertFrom-Json
Assert-True ($d.exitPhase -eq 'wait' -and $d.requestRound -eq 1) 'Missing exit phase/round'
Assert-True (!$d.wasRequestedPid -and $d.parentWasRequestedPid -and $d.parentPid -eq 123) 'Candidate relation lost'
Assert-True ($d.cimPathWithinRoots -and $d.creationMatches -and $d.nativeErrorCode -eq 31 -and !$d.exited) 'Identity/exit evidence lost'
Assert-True ($d.initialExitVerified -and !$d.initialExited) 'Initial native exit state missing'
Assert-True ($d.waitElapsedMs -ge 0 -and $d.requestedCount -eq 1) 'Wait timing missing'
Assert-True (!$script:line.Contains('private-root') -and !$script:line.Contains('private-command-token')) 'Private candidate data leaked'
Assert-True ($null -eq $script:MigrationExitContext) 'Exit context leaked after failure'
Assert-True ($script:MigrationProcessFailureDiagnostic.Contains('[installer-process]')) 'Failure summary not retained'
# New operation must not inherit a previous failure or requested PID context.
Invoke-MigrationExit {@()} {throw 'Unexpected prompt'} {throw 'Unexpected request'} {throw 'Unexpected wait'}
Assert-True (!$script:MigrationProcessFailureDiagnostic) 'Previous failure leaked into next operation'
# Real inaccessible process exercises the production scanner without touching it.
function Get-CimInstance { [pscustomobject]@{Name='jotmo.exe';ProcessId=4;ParentProcessId=0;CreationDate=$null;ExecutablePath=$null;CommandLine=$null} }
$blocked=$false
try { Invoke-MigrationExit {Get-MigrationProcesses @('C:\private-root')} {throw 'Must fail before prompt'} {} {} } catch {$blocked=$true}
Assert-True $blocked 'Unverifiable process was allowed'
$scan=($script:MigrationProcessFailureDiagnostic -replace '^\[installer-process\] ','') | ConvertFrom-Json
Assert-True ($scan.exitPhase -eq 'initial-scan' -and $scan.scanCount -eq 1 -and $scan.requestedCount -eq 0) 'Production scanner context missing'
Remove-Item Function:\Get-CimInstance
$script:MigrationProcessFailureDiagnostic=$script:line.Trim()
$script:MigrationExitFailureDiagnostic='[installer-exit] {"outcome":"failed","phase":"wait"}'
$temp=Join-Path $env:TEMP ('arkme-exit-diagnostics-'+[guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $temp | Out-Null
try {
 $script:log=Join-Path $temp 'transcript.txt';[IO.File]::WriteAllText($script:log,('x'*40000))
 function Get-ReleaseManifest { @{version='3.0.41';versionCode=319} }
 function Save-InstallerDiagnostic($Report,[string]$Directory,[scriptblock]$Send) { $script:captured=$Report }
 function Send-InstallerDiagnostic {throw 'Real upload forbidden'}
 $script:captured=$null;$script:Action='Check'
 Complete-InstallerDiagnostic 'failure' 'not_needed' 'query failure' 20
 Assert-True ($null -ne $script:captured) 'Report not created'
 $safe=Protect-InstallerDiagnosticText $script:captured.log 12000
 Assert-True ($safe.StartsWith('[installer-process]') -and $safe.Contains('[installer-exit]')) 'Truncation discarded failure context'
 Assert-True ([Text.Encoding]::UTF8.GetByteCount($safe) -le 12000) 'Log exceeded byte limit'
 # Exercise the real queue/redaction/fake transport as well as report construction.
 $script:sent=$null
 & $saveDiagnostic $script:captured (Join-Path $temp 'queue') {param($json) $script:sent=$json | ConvertFrom-Json;return $false}
 Assert-True ($null -ne $script:sent -and $script:sent.log.StartsWith('[installer-process]')) 'Summary lost in queue/transport'
 Assert-True ($script:sent.log.Contains('[installer-exit]') -and !$script:sent.log.Contains('private-root')) 'Queued context lost or leaked'
 $script:captured=$null
 Complete-InstallerDiagnostic 'cancelled'  'not_needed' 'cancelled' 20
 Assert-True ($null -eq $script:captured) 'Cancellation uploaded'
} finally {Remove-Item -LiteralPath $temp -Recurse -Force}
Write-Output 'Exit diagnostic fixtures passed.'

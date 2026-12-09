$ErrorActionPreference='Stop'
. "$PSScriptRoot\..\..\build\windows-migration.ps1" -Action Library
function Assert-True($value,$message){if(!$value){throw $message}}
$script:NsisPhase='payload-extract';$script:NsisHelperAction='Prepare';$script:NsisHelperExit='0'
$script:NsisHelperLaunchFailed='0';$script:NsisErrorFlag='1';$script:NsisExitCode='7';$script:NsisNativeUpdate='0'
$line=Get-NsisFailureDiagnostic
$data=$line.Substring('[installer-nsis] '.Length)|ConvertFrom-Json
Assert-True ($data.phase -eq 'payload-extract' -and $data.helperAction -eq 'Prepare' -and $data.helperExit -eq 0 -and !$data.helperLaunchFailed -and $data.errorFlag -and $data.exitCode -eq 7 -and !$data.nativeUpdate) 'NSIS failure snapshot lost'
foreach($phase in @('helper-Check','helper-Prepare-completed','registration','completion-marker')) {
 $script:NsisPhase=$phase
 $phaseData=(Get-NsisFailureDiagnostic).Substring('[installer-nsis] '.Length)|ConvertFrom-Json
 Assert-True ($phaseData.phase -eq $phase) 'Known phase rejected'
}
$script:NsisPhase='C:\private\secret';$script:NsisHelperAction='token=private';$script:NsisHelperExit='999999999999';$script:NsisErrorFlag='private';$script:NsisExitCode='1e3'
$invalid=Get-NsisFailureDiagnostic
$data=$invalid.Substring('[installer-nsis] '.Length)|ConvertFrom-Json
Assert-True ($data.phase -eq 'unknown' -and $data.helperAction -eq 'unknown' -and $null -eq $data.helperExit -and $null -eq $data.errorFlag -and $null -eq $data.exitCode -and !$invalid.Contains('private')) 'Untrusted NSIS arguments leaked or coerced'
$script:NsisPhase='payload-extract';$script:NsisHelperAction='Prepare';$script:NsisHelperExit='0';$script:NsisErrorFlag='1';$script:NsisExitCode='7'
$temp=Join-Path $env:TEMP ('arkme-nsis-diagnostics-'+[guid]::NewGuid().ToString('N'))
$null=New-Item -ItemType Directory $temp
$save=${function:Save-InstallerDiagnostic}
try {
 $script:log=Join-Path $temp 'transcript';[IO.File]::WriteAllText($script:log,('x'*40000))
 $script:MigrationRecoveryDiagnostic=[ordered]@{journalPresent=$false;attempted=$false;outcome='not-needed'}
 $script:Action='Rollback';$script:captured=$null
 function Get-ReleaseManifest { @{version='3.0.44';versionCode=322} }
 function Save-InstallerDiagnostic($Report,[string]$Directory,[scriptblock]$Send){$script:captured=$Report}
 function Send-InstallerDiagnostic {throw 'Real upload forbidden'}
 Complete-InstallerDiagnostic 'failure' 'completed' 'NSIS installation failed; recovery requested.' 10
 Assert-True ($null -ne $script:captured) 'Report missing'
 $script:sent=$null
 & $save $script:captured (Join-Path $temp 'queue') {param($json) $script:sent=$json|ConvertFrom-Json;return $false}
 Assert-True ($script:sent.log.StartsWith('[installer-nsis]') -and $script:sent.log.Contains('[installer-recovery]')) 'Failure context truncated by queue'
 Assert-True ($script:sent.log.Contains('not-needed') -and $script:sent.recovery -eq 'completed') 'Recovery observation changed legacy result'
 Assert-True ([Text.Encoding]::UTF8.GetByteCount($script:sent.log) -le 12000) 'Log budget exceeded'
 $script:firstId=$script:sent.event_id
 $next=[ordered]@{};foreach($key in $script:captured.Keys){$next[$key]=$script:captured[$key]};$next.event_id=[guid]::NewGuid().ToString('N');$script:retried=@()
 & $save $next (Join-Path $temp 'queue') {param($json) $script:retried+=@($json|ConvertFrom-Json);return $true}
 $original=@($script:retried|Where-Object {$_.event_id -eq $script:firstId})
 Assert-True ($original.Count -eq 1 -and $original[0].log.Contains('[installer-nsis]') -and @(Get-ChildItem (Join-Path $temp 'queue') -Filter '*.json').Count -eq 0) 'Offline retry lost context or identity'
 $script:captured=$null
 Complete-InstallerDiagnostic 'cancelled' 'completed' 'cancelled' 10
 Assert-True ($null -eq $script:captured) 'Cancellation uploaded'
} finally {Remove-Item -LiteralPath $temp -Recurse -Force}
Write-Output 'NSIS diagnostic fixtures passed.'

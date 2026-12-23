$ErrorActionPreference='Stop'
. "$PSScriptRoot\..\..\build\windows-migration.ps1" -Action Library
$root=Join-Path $env:TEMP ('arkme-io-'+[guid]::NewGuid())
$null=New-Item -ItemType Directory -Path $root
$link=Join-Path $root 'private-link'
$real=Join-Path $root 'real'
try {
 $null=New-Item -ItemType Directory -Path $real
 $null=New-Item -ItemType Junction -Path $link -Target $real
 $script:log=Join-Path $root 'transcript'
 [IO.File]::WriteAllText($log,('x'*40000))
 function Get-ReleaseManifest { @{version='3.0.47';versionCode=325} }
 $save=(Get-Item Function:Save-InstallerDiagnostic).ScriptBlock
 $script:Action='Check'
 $script:Scope='current'
 function Save-InstallerDiagnostic($Report,$Directory,$Send){
   & $save $Report (Join-Path $root 'queue') {param($json) $script:captured=$json|ConvertFrom-Json; return $true}
 }
 function Assert-FileReport($failure){
   $script:captured=$null
   Complete-InstallerDiagnostic 'failure' 'not_needed' $failure.Message 10 $failure.Data['installerFile']
   $line=($script:captured.log -split "`n")[0]
   if(!$line.StartsWith('[installer-file] ') -or $line.Contains('private-link') -or $line.Contains($root)){throw 'Missing or unsafe file diagnostic'}
   Write-Host $line
   return ($line.Substring('[installer-file] '.Length)|ConvertFrom-Json)
 }
 $depth=0
 foreach($path in @($link,(Join-Path $link 'arkme'))){
   try { $null=Assert-LocalPath $path; throw 'junction accepted' } catch {
    if($_.Exception.Message -notlike 'Install paths containing links*'){throw}
    $data=Assert-FileReport $_.Exception
    if($data.operation -ne 'path-check' -or $data.depth -ne $depth -or $data.linkType -ne 'Junction'){throw 'Wrong junction context'}
    $depth++
   }
 }
 $script:Action='Apply'
 $src=Join-Path $root 'payload'
 $dst=Join-Path $real 'arkme.exe'
 $copy=(Get-Item Function:Copy-DurableFile).ScriptBlock
 function Copy-DurableFile($Source,$Target){
   & $copy $Source $Target
   if($script:hold){$script:handle=[IO.File]::Open($Target,'Open','Read','Read')}
 }
 foreach($hold in @($true,$false)){
   [IO.File]::WriteAllText($src,'test')
   $hash=(Get-FileHash $src).Hash
   try { Install-StagedFile $src $dst $hash; if($hold){throw 'lock ignored'} }
   catch {
    if(!$hold -or $_.Exception.Message -notlike 'Atomic replacement failed*'){throw}
    $data=Assert-FileReport $_.Exception
    if($data.operation -ne 'move' -or $data.hresult -ne '80070020' -or !$data.transferExists -or $data.targetExists -or !$data.launcher){throw 'Wrong move context'}
   } finally {if($hold){$script:handle.Dispose()}}
 }
 if([IO.File]::ReadAllText($dst) -ne 'test'){throw 'wrong bytes'}
 'normal move passed'
} finally {
 if([IO.Directory]::Exists($link)){[IO.Directory]::Delete($link)}
 Remove-Item -LiteralPath $root -Force -Recurse
}

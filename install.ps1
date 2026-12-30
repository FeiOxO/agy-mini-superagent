[CmdletBinding()]
param(
    [string]$NodePath,
    [switch]$PackOnly,
    [switch]$Update
)

$ErrorActionPreference = 'Stop'
$pluginName = 'agy-mini-superagent'
$manifest = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $PSScriptRoot 'plugin.json') | ConvertFrom-Json
if ($manifest.name -ne $pluginName -or $manifest.version -notmatch '^\d+\.\d+\.\d+$') { throw 'Unexpected plugin manifest.' }
$agy = (Get-Command agy.exe -ErrorAction Stop).Source

function Find-NodeRuntime {
    if ($NodePath) {
        $candidates = @((Get-Item -LiteralPath $NodePath).FullName)
    } else {
        $candidates = @((Get-Command node.exe -All -ErrorAction SilentlyContinue).Source)
        $nvmRoots = @(
            (Join-Path $env:USERPROFILE 'scoop\persist\nvm\nodejs'),
            (Join-Path $env:LOCALAPPDATA 'Author Software\nvm\nodejs')
        )
        $versions = foreach ($nvmRoot in $nvmRoots) {
            Get-ChildItem -LiteralPath $nvmRoot -Directory -ErrorAction SilentlyContinue |
                Where-Object { $_.Name -match '^v\d+\.\d+\.\d+$' } |
                Sort-Object { [version]$_.Name.Substring(1) } -Descending |
                ForEach-Object { Join-Path $_.FullName 'node.exe' }
        }
        $candidates = $candidates + @($versions)
    }
    foreach ($exe in $candidates) {
        if (!$exe -or !(Test-Path -LiteralPath $exe -PathType Leaf)) { continue }
        try {
            $resolved = & $exe --no-warnings -e 'const [major,minor]=process.versions.node.split(`.`).map(Number); if (major<22 || (major===22 && minor<13)) process.exit(1); require(`node:sqlite`); console.log(process.execPath)' 2>$null
            if ($LASTEXITCODE -eq 0 -and $resolved) { return $resolved.Trim() }
        } catch { continue }
    }
    throw 'Node.js 22.13+ with node:sqlite is required. Supply -NodePath with the full path to node.exe.'
}

function Write-JsonFile($path, $value) {
    $json = ConvertTo-Json -InputObject $value -Depth 30
    [IO.File]::WriteAllText($path, $json, [Text.UTF8Encoding]::new($false))
}

function Test-Plugin($target) {
    & $agy plugin validate $target --strict
    if ($LASTEXITCODE -ne 0) { throw "Plugin validation failed for $target" }
}

function Update-Plugin($existing, $stage) {
    $expected = Join-Path $env:USERPROFILE ".gemini\config\plugins\$pluginName"
    $destination = (Get-Item -LiteralPath $existing.path).FullName
    if ($destination -ne $expected) { throw "Expected a user installation at $expected" }
    $local = Get-Content -LiteralPath (Join-Path $destination 'plugin.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($local.name -ne $pluginName -or [version]$local.version -gt [version]$manifest.version) {
        throw 'Unexpected plugin name or version. Refusing to downgrade.'
    }
    $checkActive = @'
const {existsSync} = require('node:fs');
const {join} = require('node:path');
const {homedir} = require('node:os');
const file = join(process.env.AGY_MINI_HOME || join(homedir(), '.agy-mini-superagent'), 'dispatch.sqlite');
if (existsSync(file)) {
  const db = new (require('node:sqlite').DatabaseSync)(file, {readOnly:true});
  const active = db.prepare(`SELECT 1 FROM tasks WHERE status IN ('queued','running') LIMIT 1`).get();
  db.close();
  if (active) process.exit(2);
}
'@
    & $runtime --no-warnings -e $checkActive
    if ($LASTEXITCODE -ne 0) { throw 'Wait for queued and running tasks to finish before updating.' }
    $changes = foreach ($file in Get-ChildItem -LiteralPath $stage -File -Recurse) {
        $relative = $file.FullName.Substring($stage.Length + 1)
        $target = Join-Path $destination $relative
        if (!(Test-Path -LiteralPath $target)) {
            [pscustomobject]@{ Source = $file.FullName; Target = $target; Original = $null }
        } elseif (!(Test-Path -LiteralPath $target -PathType Leaf)) {
            throw "Expected a file at $relative"
        } elseif ((Get-FileHash -LiteralPath $target).Hash -ne (Get-FileHash -LiteralPath $file.FullName).Hash) {
            [pscustomobject]@{ Source = $file.FullName; Target = $target; Original = [IO.File]::ReadAllBytes($target) }
        }
    }
    if (!$changes) { return }
    if ($existing.enabled) {
        & $agy plugin disable $pluginName
        if ($LASTEXITCODE -ne 0) { throw 'Could not pause the installed plugin.' }
    }
    $written = [Collections.Generic.List[object]]::new()
    try {
        foreach ($change in $changes) {
            if ($null -eq $change.Original) {
                [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($change.Target))
                [IO.File]::Copy($change.Source, $change.Target, $false)
                $written.Add($change)
            } else {
                $written.Add($change)
                Copy-Item -LiteralPath $change.Source -Destination $change.Target -Force
            }
            if ((Get-FileHash -LiteralPath $change.Target).Hash -ne (Get-FileHash -LiteralPath $change.Source).Hash) {
                throw "Could not verify $($change.Target)"
            }
        }
        Test-Plugin $destination
    } catch {
        foreach ($change in $written) {
            if ($null -eq $change.Original) {
                Remove-Item -LiteralPath $change.Target -Force
            } else {
                [IO.File]::WriteAllBytes($change.Target, $change.Original)
            }
        }
        throw
    } finally {
        if ($existing.enabled) {
            & $agy plugin enable $pluginName
            if ($LASTEXITCODE -ne 0) { throw 'Could not reactivate the installed plugin.' }
        }
    }
    Write-Host "Verified $($written.Count) updated files."
}

$runtime = Find-NodeRuntime
Write-Host "Runtime $runtime"
$dist = Join-Path $PSScriptRoot 'dist'
$stage = Join-Path $dist "windows\$pluginName"
[void][IO.Directory]::CreateDirectory($stage)
$files = @('plugin.json', 'mcp_config.json', 'hooks.json', 'install.ps1', 'README.md', 'src', 'sidecars', 'skills')
foreach ($file in $files) {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $file) -Destination $stage -Recurse -Force
}
Test-Plugin $stage

# The zip remains portable. Only the local installation uses absolute runtime paths.
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = Join-Path $dist "$pluginName-$($manifest.version).zip"
$temporaryZip = Join-Path $dist "$pluginName-$([guid]::NewGuid()).zip"
[IO.Compression.ZipFile]::CreateFromDirectory($stage, $temporaryZip)
Test-Plugin $temporaryZip
Move-Item -LiteralPath $temporaryZip -Destination $zip -Force
Write-Host "Package $zip"

$mcpFile = Join-Path $stage 'mcp_config.json'
$mcp = Get-Content -Raw -Encoding UTF8 -LiteralPath $mcpFile | ConvertFrom-Json
$mcp.mcpServers.ms.command = $runtime
Write-JsonFile $mcpFile $mcp

$sidecarFile = Join-Path $stage 'sidecars\dispatch\sidecar.json'
$sidecar = Get-Content -Raw -Encoding UTF8 -LiteralPath $sidecarFile | ConvertFrom-Json
$sidecar.command = $runtime
Write-JsonFile $sidecarFile $sidecar

$hooksFile = Join-Path $stage 'hooks.json'
$hooks = Get-Content -Raw -Encoding UTF8 -LiteralPath $hooksFile | ConvertFrom-Json
$group = $hooks.'mini-superagent'
$handlers = @($group.SessionStart) + @($group.PreInvocation) + @($group.Stop) + @($group.PreToolUse[0].hooks)
foreach ($handler in $handlers) {
    $handler.command = '"' + $runtime + '" ./src/hook.mjs'
}
Write-JsonFile $hooksFile $hooks
Test-Plugin $stage
if ($PackOnly) { return }

$existing = & $agy plugin list --json | ConvertFrom-Json | Where-Object { $_.name -eq $pluginName }
if ($existing) {
    if (!$Update) { throw "Already installed at $($existing.path). Run install.ps1 -Update to upgrade." }
    Update-Plugin $existing $stage
} else {
    & $agy plugin install $stage
    if ($LASTEXITCODE -ne 0) { throw 'Antigravity could not install the plugin.' }
}
$installed = & $agy plugin list --json | ConvertFrom-Json | Where-Object { $_.name -eq $pluginName }
if (!$installed -or $installed.version -ne $manifest.version) { throw 'Plugin inventory version mismatch.' }
if ((!$existing -or $existing.enabled) -and !$installed.enabled) { throw 'The plugin is not enabled in the Antigravity inventory.' }
Test-Plugin $installed.path
Write-Host "Installed $pluginName $($installed.version) at $($installed.path)"

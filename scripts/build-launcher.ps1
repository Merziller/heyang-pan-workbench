<#
.SYNOPSIS
  使用 Windows 自带 .NET Framework 4.x csc.exe 编译零依赖 Win32 GUI 启动器 HeyangPanLauncher.exe。
.DESCRIPTION
  生成 Win32 GUI 子系统可执行文件（/target:winexe），内嵌官方品牌图标 assets\icon.ico，
  在 Win11 26H2 + Windows Terminal 默认终端环境下彻底实现 0 黑窗、0 conhost.exe、0 WindowsTerminal.exe。
  Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
#>
[CmdletBinding()]
param(
    [string]$OutPath = ""
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$SourceFile = Join-Path $Root 'scripts\launcher.cs'
$IconFile = Join-Path $Root 'assets\icon.ico'
if ([string]::IsNullOrWhiteSpace($OutPath)) {
    $OutPath = Join-Path $Root 'HeyangPanLauncher.exe'
}

if (-not (Test-Path -LiteralPath $SourceFile -PathType Leaf)) {
    throw "未找到源码文件：$SourceFile"
}

$cscCandidates = @(
    (Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'),
    (Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe')
)
$csc = $cscCandidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
if (-not $csc) {
    throw "未找到 Windows 内置 .NET Framework 4.x csc.exe"
}

$cscArgs = @(
    '/nologo',
    '/target:winexe',
    '/optimize+',
    '/platform:anycpu',
    '/codepage:65001',
    '/utf8output',
    '/r:System.dll',
    "/out:$OutPath"
)
if (Test-Path -LiteralPath $IconFile -PathType Leaf) {
    $cscArgs += "/win32icon:$IconFile"
}
$cscArgs += $SourceFile

Write-Host "[build-launcher] Compiling $SourceFile -> $OutPath" -ForegroundColor Cyan
& $csc @cscArgs
if ($LASTEXITCODE -ne 0) {
    throw "csc.exe 编译失败，退出码 $LASTEXITCODE"
}

# 校验 PE 子系统确为 2 (IMAGE_SUBSYSTEM_WINDOWS_GUI)
$fs = [System.IO.File]::OpenRead($OutPath)
try {
    $br = New-Object System.IO.BinaryReader($fs)
    $fs.Seek(0x3C, [System.IO.SeekOrigin]::Begin) | Out-Null
    $peOffset = $br.ReadInt32()
    $fs.Seek($peOffset + 24 + 68, [System.IO.SeekOrigin]::Begin) | Out-Null
    $subsystem = $br.ReadUInt16()
    if ($subsystem -ne 2) {
        throw "编译产物子系统校验失败：期望 2 (Win32 GUI)，实际 $subsystem"
    }
} finally {
    $fs.Dispose()
}

$sizeKB = [Math]::Round((Get-Item -LiteralPath $OutPath).Length / 1024, 1)
Write-Host "[OK] Built $OutPath ($sizeKB KB, PE Subsystem=2 Win32 GUI)" -ForegroundColor Green

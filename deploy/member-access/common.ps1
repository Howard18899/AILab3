$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
$bin = "$env:SystemRoot\System32\OpenSSH"
$ssh = "$bin\ssh.exe"
$keygen = "$bin\ssh-keygen.exe"
if (!(Test-Path $ssh) -or !(Test-Path $keygen)) {throw '请先在 Windows 可选功能中安装 OpenSSH 客户端。'}
$cfg = Get-Content -Raw -Encoding UTF8 -LiteralPath .\server.json | ConvertFrom-Json
$endpoint = [string]$cfg.address
if ($endpoint -notmatch '^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$' -or $cfg.port -lt 1 -or $cfg.port -gt 65535) {throw '服务器地址无效。'}
$opts = @('-F','none','-p',[string][int]$cfg.port,'-o','BatchMode=yes','-o','ConnectTimeout=12','-o','IdentitiesOnly=yes',
  '-o','IdentityAgent=none','-o','StrictHostKeyChecking=yes','-o','GlobalKnownHostsFile=none','-o','HostKeyAlgorithms=ssh-ed25519',
  '-o','UserKnownHostsFile=./known_hosts','-o','UpdateHostKeys=no','-o','ForwardAgent=no')
function Read-MemberPublicKey([string]$line) {
    if ($line.Trim() -cnotmatch '^ssh-ed25519 ([A-Za-z0-9+/]{68})(?:\s+.*)?$') {throw '只接受 ssh-ed25519 开头的一整行组员公钥。请勿输入私钥。'}
    $blob = $Matches[1]
    $raw = [Convert]::FromBase64String($blob)
    if ([Convert]::ToBase64String($raw[0..18]) -cne 'AAAAC3NzaC1lZDI1NTE5AAAAIA==') {throw '公钥格式有误。'}
    $hash = [Security.Cryptography.SHA256]::Create().ComputeHash($raw)
    $id = [BitConverter]::ToString($hash).Replace('-','').Substring(0,16).ToLowerInvariant()
    $fp = [Convert]::ToBase64String($hash).TrimEnd('=')
    return [pscustomobject]@{ Blob=$blob; Id=$id; Fingerprint="SHA256:$fp" }
}

param([ValidateSet('check','list','grant','both','demos','all','revoke')][string]$Action)
. "$PSScriptRoot\common.ps1"
$key = Join-Path $env:USERPROFILE 'Downloads\_ailab4.pem'
if (!(Test-Path -LiteralPath $key -PathType Leaf)) {
    $key=(Read-Host '请输入本机管理员 SSH 私钥的文件路径，不要粘贴私钥内容').Trim('"')
    if (!(Test-Path -LiteralPath $key -PathType Leaf)) {throw '找不到管理员密钥。'}
}
if ($cfg.operator -cnotmatch '^[a-z_][a-z0-9_-]{0,30}$') {throw '请核对部署账号。'}
function Invoke-MemberAdmin([string]$operation) {
    $script = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'manage.py')).Replace([Environment]::NewLine,[string][char]10)
    $OutputEncoding = New-Object Text.UTF8Encoding($false)
    $script | & $ssh @opts -i $key -T ($cfg.operator+'@'+$endpoint) ('sudo -n python3 - '+$operation)
    if ($LASTEXITCODE -ne 0) {throw '操作失败。请核实服务器身份、SSH 权限、免交互 sudo 和上方具体提示。'}
}
if ($Action -in 'grant','both','demos','all') {
    $line=Read-Host '请粘贴组员公钥文件中的一整行（ssh-ed25519 开头）'
    $device=Read-MemberPublicKey $line
    $scope=if($Action -eq 'grant') {'仅正式平台'} elseif ($Action -eq 'demos') {'仅预设和空白演示（预设含超级管理员）'} elseif ($Action -eq 'all') {'正式平台和两个演示（预设含超级管理员）'} else {'正式平台和空白演示'}
    Write-Host "设备编号  $($device.Id)    权限  $scope"
    Write-Host "指纹  $($device.Fingerprint)"
    Write-Host '请与组员核对身份和设备编号。首次授权会安装限权 SSH 规则、检查并重载 SSH 服务。'
    if ((Read-Host '确认开通请输入 YES') -cne 'YES') {Write-Host '已取消。';exit 0}
    Invoke-MemberAdmin ($Action+' '+$device.Blob)
    Write-Host '请另在平台中为对方创建个人账号，并记录组员姓名和设备编号。'
} elseif ($Action -eq 'revoke') {
    Invoke-MemberAdmin 'list'
    $id=(Read-Host '请输入要撤销的 16 位设备编号').Trim()
    if ($id -cnotmatch '^[0-9a-f]{16}$') {throw '设备编号格式不正确。'}
    if ((Read-Host "确认撤销 $id 的隧道并断开连接请输入 YES") -cne 'YES') {Write-Host '已取消。';exit 0}
    Invoke-MemberAdmin ('revoke '+$id)
    Write-Host '若组员离开项目，请另行处理其平台账号。'
} else {
    Invoke-MemberAdmin $Action
}

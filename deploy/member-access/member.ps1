param([ValidateSet('setup','formal','blank','sample')][string]$Action)
. "$PSScriptRoot\common.ps1"
$folder = Join-Path $env:LOCALAPPDATA ('AILab3\Member\'+$cfg.site)
if ($cfg.site -cnotmatch '^[0-9a-f]{16}$') {throw '站点标识无效。'}
$key = Join-Path $folder 'id_ed25519'
if ($Action -eq 'setup') {
    if (!(Test-Path -LiteralPath $key)) {
        if (Test-Path -LiteralPath "$key.pub") {throw '本机缺少原私钥。请先联系负责人撤销旧设备。'}
        [void][IO.Directory]::CreateDirectory($folder)
        $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
        $acl = New-Object Security.AccessControl.DirectorySecurity
        $acl.SetOwner($sid)
        $acl.SetAccessRuleProtection($true,$false)
        $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow')))
        Set-Acl -LiteralPath $folder -AclObject $acl
        & $keygen -q -t ed25519 -N '""' -C AILab3 -f $key
        if ($LASTEXITCODE -ne 0) {throw '生成密钥失败，请确认当前用户能写入本机应用数据目录。'}
    }
    $line = & $keygen -y -P '""' -f $key
    if ($LASTEXITCODE -ne 0) {throw '无法读取本机密钥，请联系负责人。'}
    $device = Read-MemberPublicKey $line
    $publicFile = Join-Path $PSScriptRoot '发给负责人-公钥.txt'
    [IO.File]::WriteAllText($publicFile,("ssh-ed25519 "+$device.Blob+" AILab3-"+$device.Id),[Text.Encoding]::ASCII)
    Write-Host "设备编号  $($device.Id)"
    Write-Host "公钥指纹  $($device.Fingerprint)"
    Write-Host '请私下将本目录的「发给负责人-公钥.txt」发给负责人，等对方确认授权。'
    Write-Host '仅在本机保留私钥。重复运行本步骤会沿用原设备编号。'
    exit 0
}
if (!(Test-Path -LiteralPath "$key.pub") -or !(Test-Path -LiteralPath $key)) {throw '请先双击「首次配置.cmd」，将公钥发给负责人授权。'}
$device = Read-MemberPublicKey (Get-Content -Raw -LiteralPath "$key.pub")
$blank = $Action -eq 'blank'
$sample = $Action -eq 'sample'
$remote = if ($blank) {6769} elseif ($sample) {6768} else {6767}
$label = if ($blank) {'空白演示'} elseif ($sample) {'预设演示'} else {'正式平台'}
$socket = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,0)
$socket.Start()
$port = $socket.LocalEndpoint.Port
$socket.Stop()
$url = "http://127.0.0.1:$port/"
Write-Host "正在连接 $label    设备编号 $($device.Id)"
$tunnelArgs = $opts + @('-i',('"'+$key+'"'),'-o','ExitOnForwardFailure=yes','-o','ServerAliveInterval=20',
    '-o','ServerAliveCountMax=3','-N','-T','-L',("127.0.0.1:"+$port+":127.0.0.1:"+$remote),("ailabm-"+$device.Id+"@"+$endpoint))
$proc = Start-Process -FilePath $ssh -ArgumentList $tunnelArgs -WorkingDirectory $PSScriptRoot -PassThru -NoNewWindow
try {
    $ready=$false
    for ($i=0; $i -lt 40; $i++) {
        Start-Sleep -Milliseconds 400
        if ($proc.HasExited) {throw 'SSH 连接失败。请确认设备已授权、网络可访问、主机身份正确。主机身份变化时请联系负责人。'}
        try {
            $req=[Net.HttpWebRequest]::Create($url+'lab-api/mode')
            $req.Proxy=$null
            $req.Timeout=1800
            $req.AllowAutoRedirect=$false
            $res=$req.GetResponse()
            try {
                $version=$res.Headers['X-AILab-Version']
                $mode=([IO.StreamReader]::new($res.GetResponseStream())).ReadToEnd() | ConvertFrom-Json
            } finally {$res.Close()}
        } catch {
            if ($i -ge 8 -and (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Where-Object OwningProcess -eq $proc.Id)) {break}
            continue
        }
        if ($version -ne '3' -or $mode.blankDemo -ne $blank -or $mode.demo -ne ($blank -or $sample)) {throw '平台版本或模式不符，已停止。'}
        if ($blank -and $mode.initialSetup) {throw '请等待负责人完成空白演示的首次初始化。'}
        if ($proc.HasExited) {throw '连接已中断，请重新打开。'}
        $ready=$true
        break
    }
    if (!$ready) {throw '平台未响应，请让负责人核对该入口的授权和平台状态。'}
    Write-Host "已连接 $label    $url"
    Write-Host '预设演示可快捷登录，其他入口使用个人账号。使用期间保留窗口，结束后先退出网页账号，再关闭窗口。'
    Start-Process $url
    $proc.WaitForExit()
    Write-Host '连接已结束。重新双击入口可以重连。'
} finally {
    if (!$proc.HasExited) {$proc.Kill()}
}

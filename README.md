# 课程实验室 · 从零部署

这是一套可自行部署的课程实验平台。交付包包含 Vue 前端、Express 服务、SQLite 初始化逻辑、已构建的网页、学生工作区和团队 Git 辅助镜像的构建源码。首次启动会在本机创建数据库和管理员，学生、课次、作业和公共素材由演示者自行添加。

## 第一次启动

建议使用独立 Linux 环境，安装 Node.js 22.23.4 或兼容的更新版本及 npm。安装依赖需要访问 npm 仓库。若 node-pty 提示需要本机编译，请安装 Python 3、make 和 C++ 工具链。

解压后在 vibe-coding-demo 目录执行以下命令。

```sh
umask 077
cp .env.example .env
npm ci
npm start
```

在浏览器打开 http://127.0.0.1:6767 。在部署机上使用文本编辑器打开 data/bootstrap-admin.txt，按文件内的初始账号和随机密码登录，然后按提示设置新密码。这个文件包含首次登录凭据，请仅由部署者读取。重启时会沿用已有的管理员和课程数据。需要另一套空白演示时，在新的目录解压并使用独立的 DATA_DIR。

## 五分钟演示

1. 登录管理员，在「课程与作业」中修改课程名称，新建一个演示课次，填写作业说明。
2. 打开「公共素材」，上传自制的 welcome.txt。
3. 用浏览器无痕窗口打开登录页，点击「免登录下载公共素材」，下载并核对文件。
4. 在「运行管理」查看操作记录。学生账户、模型用量和工作区在完成下面的集成后可体验。

以上管理员和公共素材流程只需要 Node.js。要修改前端，编辑 src 后运行 npm run check，生成的新网页会写入 dist。若要让其他人远程访问，配置 HTTPS 反向代理并将 PUBLIC_ORIGIN 改为对外地址；回环地址适用于本机演示。

## 启用学生、模型与容器

- 在演示专用 Linux Docker 主机上部署。平台按用户编号命名容器、网络和卷，同一 Docker daemon 上的多套平台可能使用相同名称。
- 学生建号会同步创建 New API 账号及模型令牌。准备自己的兼容 New API 实例、PostgreSQL 和模型渠道。令牌创建、撤销和缓存处理依赖该实例的数据库结构及 Docker 容器；实现包含 rc44 系列兼容逻辑。使用 Redis 的实例还需要可用的 redis-cli。
- 在 .env 中设置 NEW_API_INTERNAL_URL、学生容器可达的 NEW_API_OPENAI_BASE_URL 和 NEW_API_ANTHROPIC_BASE_URL，以及 NEW_API_CONTAINER、NEW_API_POSTGRES_CONTAINER、NEW_API_POSTGRES_USER 和 NEW_API_POSTGRES_DB。模型列表与模型名称应匹配自己的渠道。下面的 setup 命令会在指定中转实例创建或校验专用管理员并写回本地服务凭据和加密密钥，首次引导会修改 Root 访问令牌。仅对本次演示专用实例执行，完成后重启平台并妥善保留 .env。
- 使用支持 BuildKit 的 Docker，在项目根目录构建两个镜像。学生镜像构建需要访问基础镜像及系统、npm 和 Python 软件源。默认镜像目录指向下列学生镜像标签。按演示机网络设置宿主机防火墙和容器可达的模型端点。学生编辑器与终端通过平台鉴权入口访问。

```sh
docker build -t vibe-student:demo deploy/student-image
npm run build:teamwork-image
npm run setup:new-api
```

重新启动平台，在「运行管理」中创建虚构学生。用该账号首次登录、修改密码并初始化工作区。在管理端为演示账号开启团队协作后，可体验团队 Git 和团队作业。真实推理调用使用接收方中转实例配置的额度。

## 可选配置

企业微信通知通过 WECOM_WEBHOOK_URL 启用。统一认证使用 IAAA_APP_ID、IAAA_APP_KEY、IAAA_CALLBACK_URL、IAAA_LOGIN_URL 和 IAAA_VALIDATE_URL，供应方需兼容此 IAAA 协议。默认使用本地账号密码。deploy/vibe-coding-class.service 提供 Linux 服务模板，使用前应按本机安装位置核对 WorkingDirectory、EnvironmentFile 和 Node 可执行文件的绝对路径。

数据库、上传内容和引导凭据保存在 DATA_DIR，默认 ./data。交付给下一位体验者时使用原始 ZIP。已运行的目录包含该次体验的数据与凭据。

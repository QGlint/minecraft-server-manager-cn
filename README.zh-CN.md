# Minecraft Server Manager 简体中文版

[项目首页](README.md) · [English](README.en.md) · [服务端配置](docs/README.md) · [备份与恢复](docs/backups.md)

这是基于 [anefzaoui/minecraft-server-manager](https://github.com/anefzaoui/minecraft-server-manager) 的分支，沿用官方 [itzg/minecraft-server](https://github.com/itzg/docker-minecraft-server) 镜像。可在创建向导选择 LittleSkin，按地区选择下载源，也可以管理已有实例的额外环境变量。

## 使用 CN 镜像安装

在装有 Docker 和 Compose 的 Linux 主机上运行以下命令安装面板。默认目录为 `/opt/msm`，以下命令只监听 `127.0.0.1:25564`。如需远程访问，可使用 SSH 端口转发或指定受保护的局域网地址。省略 `--bind` 时脚本默认监听 `0.0.0.0:25564`。

```sh
curl -fsSL https://raw.githubusercontent.com/QGlint/minecraft-server-manager-cn/main/deploy/install.sh | sudo bash -s -- --cn --bind 127.0.0.1
```

`--cn` 在首次生成的 `.env` 中写入 `MSM_REGION=CN`、`MSM_LANGUAGE=zh-CN` 和 `MSM_DOWNLOAD_SOURCE=auto`，已有配置保持不变。

脚本先拉取 `ghcr.io/qglint/minecraft-server-manager-cn:latest`。拉取失败时，依次尝试本机同标签镜像、最新 Release 中带有 SHA-256 校验的对应架构镜像、从 GitHub 下载 `main` 源码压缩包并用 Docker 构建。镜像校验失败会停止安装。最后一步需要能访问 codeload、Node 基础镜像和 npm 仓库，无需 Git。若不希望本机构建，可在执行脚本时设置 `MSM_ALLOW_BUILD=0`。游戏容器仍然使用 itzg 镜像。SELinux 强制模式下脚本生成的 Compose 会对面板容器使用 `label=disable`，请只安装可信版本。

默认安装和更新都使用 `latest`。若要锁定版本，可在命令末尾追加 `--tag v0.15.5`，对应的发布包和源码也会使用这个版本。使用 [Tailscale 监听](README.md#通过-tailscale-访问面板)或自定义地址时，重新安装或更新也要保留 `--bind`。

### 游戏服务器 Docker 镜像源

在「设置 → 下载源」中选择游戏镜像源，点击「保存下载源」。页面显示保存后的首选仓库。只有管理员可以修改。保存无需重启 Docker，也不会重建现有实例。下次创建、重建或检查更新时使用新设置。

- **自动**　地区为中国且下载源为自动，或手动选择 BMCLAPI 时，优先用 [DaoCloud 公共镜像站](https://github.com/DaoCloud/public-image-mirror)。拉取失败时依次尝试 GHCR 和 Docker Hub 的同一个 Java 标签。其他下载模式默认使用 Docker Hub。创建和重建会先复用本机可用的镜像。
- **Docker Hub**　使用 `itzg/minecraft-server`，Docker 守护进程配置的加速器仍然生效。
- **GHCR**　使用 `ghcr.io/itzg/minecraft-server`。如果公共镜像站同步延迟，可直接切换至此仓库。
- **DaoCloud**　指定 `docker.m.daocloud.io/itzg/minecraft-server`。公共镜像站有白名单和限流，标签同步可能延迟。
- **自定义**　填写可信的公网 HTTPS 镜像站域名或路径前缀，例如 `registry.example.org/docker.io`。面板自动追加 `/itzg/minecraft-server` 和 Java 标签。不要填写凭据或端口。手动选择时只使用所选仓库。

部署配置中的 `MC_IMAGE_REPO` 优先级最高，设置后面板选择框只读。`MC_IMAGE_REPO_CN` 仅在国内自动模式下替代内置 DaoCloud 选项。显式配置的仓库不会自动切换。该设置不修改宿主机 Docker 配置，也不影响 MSM 面板使用的 GHCR 镜像或模组下载。

### 国内模式下的 NeoForge 选版

选择具体的 Minecraft 版本后，NeoForge 版本可以留空。启动时，面板从镜像的 Maven 版本列表选择匹配的最新正式版。如果该 Minecraft 版本只有测试版，就选择最新 Beta。面板会在控制台显示选中的版本，校验安装器后交给 itzg。自动选择不会写回实例配置。

如需限制版本范围，填写 `latest` 仅选正式版，填写 `beta` 仅选测试版，也可以指定完整版本号。自定义安装器仍由 itzg 处理。

### 手动使用 Compose

此方式需要可拉取的镜像或本地导入的镜像。在新目录下载 Compose 文件，也可以直接复制该文件到目标机。首次运行以下命令会创建数据目录和配置文件。已有部署请保留原有配置和数据路径。

```sh
curl -fSL https://raw.githubusercontent.com/QGlint/minecraft-server-manager-cn/main/docker-compose.yml -o docker-compose.yml
mkdir -p data
test -f .env || printf 'DATA_DIR_HOST=%s/data\nMSM_REGION=CN\n' "$PWD" > .env
docker compose config --quiet
docker compose pull panel
docker compose up -d panel
```

更新时先备份整个数据目录，包括隐藏文件、数据库和密钥，再运行最后两条命令。一个数据目录只能由一个面板管理。使用镜像归档离线安装时，先运行 `docker image load -i panel.tar.gz`，在 `.env` 中指定导入的 `PANEL_IMAGE` 和 `PANEL_PULL_POLICY=never`，跳过拉取步骤。

也可以下载 [安装脚本](deploy/install.sh) 后执行 `sudo bash install.sh --bind 127.0.0.1`。脚本默认安装到 `/opt/msm`。地区等设置可写入该目录下的 `.env`，然后在该目录执行 `docker compose up -d`。

## 从源码构建

需要 Linux、Docker Engine、Compose v2 或更高版本，以及可访问 Docker 的账号。在本分支的仓库根目录运行以下命令。已有 `.env` 时请直接编辑它，避免覆盖现有设置。

```sh
mkdir -p data
test -f .env || printf 'DATA_DIR_HOST=%s/data\nMSM_REGION=CN\n' "$PWD" > .env
docker compose config --quiet
docker compose -f docker-compose.yml -f compose.build.yml up -d --build
docker compose logs --tail=60 panel
```

默认只监听 [本机 25564 端口](http://127.0.0.1:25564)。从其他设备访问时，可通过 SSH 本地端口转发或受保护的反向代理连接。若初始化页面要求六位 PIN 码，请查看面板容器启动日志。不要公开日志中的 PIN。面板能控制宿主机 Docker，只有可信管理员应能访问它。务必保护 RCON 端口。

首次设置时选择国家或地区和时区。国内可选中国和 `Asia/Shanghai`。设置页面和右上角可单独切换简体中文、英文或自动，浏览器会记住选择。容器内的地区可能与宿主机不同，首次启动可用 `MSM_REGION=CN` 指定。国际部署可删除此项，在面板选择实际地区，或将下载源设为官方。

> 后续源码部署命令也要带上 `-f docker-compose.yml -f compose.build.yml`，或在 `.env` 中指定 `PANEL_IMAGE=msm-cn:local` 和 `PANEL_PULL_POLICY=never`。

### 常用配置

在 Compose 同目录的 `.env` 中填写，调整后运行 `docker compose up -d`。面板内已保存的地区和下载源优先使用。镜像仓库和构建源应由部署者选用可信服务。

| 变量                               | 用途                                                                                                          |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `DATA_DIR_HOST`                    | 必填，宿主机绝对路径。面板容器内映射为 `/data`。                                                              |
| `PANEL_HOST`、`PANEL_PORT`         | 面板宿主机监听地址和端口，默认为 `127.0.0.1` 和 `25564`。                                                     |
| `MSM_REGION`、`MSM_LANGUAGE`       | 初始国家代码及默认语言。语言可用 `auto`、`zh-CN` 或 `en`。                                                    |
| `MSM_DOWNLOAD_SOURCE`              | 初始值可用 `auto`、`official`、`bmclapi` 或 `custom`。                                                        |
| `MSM_MIRROR_URL`                   | 自定义源使用兼容 BMCLAPI 的公网 HTTPS 根地址，不含凭据、查询参数和片段。                                      |
| `MSM_CACHE_DIR`                    | `DATA_DIR_HOST/cache/` 下的子目录名，默认 `downloads`。允许字母、数字、短横线和下划线。                       |
| `MC_IMAGE_REPO_CN`                 | 国内模式下可选的 itzg 镜像仓库，不带标签，需要同步 `latest` 及所需的 Java 标签。                              |
| `MC_IMAGE_REPO`                    | 所有地区使用的固定仓库。设置后优先于国内仓库。留空使用地区策略。                                              |
| `NODE_IMAGE`、`NPM_REGISTRY`       | 构建面板时使用的 Node 24 Alpine 基础镜像和 npm 仓库。请勿把凭据写入构建参数。                                 |
| `PANEL_IMAGE`、`PANEL_PULL_POLICY` | 已发布的面板镜像及拉取策略。默认使用 CN 镜像和 `missing`。源码构建文件另有 `msm-cn:local` 和 `build` 默认值。 |
| `PANEL_RELEASE_REPO`               | 面板版本检查使用的 GitHub 仓库，格式为 `组织/仓库`。留空检查 CN 仓库，检查本身不会替换容器。                  |

Docker 拉取发生在面板启动之前。默认使用宿主机已有的 Docker Hub 镜像加速配置，不会自动修改守护进程或安装证书。无法直接拉取时可使用已同步的可信仓库，或在联网环境用 `docker image save` 导出并在目标机用 `docker image load` 导入。游戏 Java 运行时随 itzg 镜像提供，无需在宿主机另装 Java。

### 启用 SELinux 的主机

数据目录使用 Docker 的 [共享标签 `:z`](https://docs.docker.com/engine/storage/bind-mounts/#configure-the-selinux-label)，让面板和游戏容器能共同访问。请只挂载独立的数据目录，切勿将整个主目录、系统目录或 Docker 套接字重新标记。

若面板日志显示连接 Docker 出现 `EACCES`，请先检查套接字权限和 SELinux 审计记录。优先使用部署环境已有的最小权限策略。确认是 SELinux 拒绝访问、且信任当前面板镜像时，可选择以下兼容配置。它通过 Docker 的 [label=disable](https://docs.docker.com/reference/cli/docker/container/run/) 取消面板容器的标签隔离，宿主机和游戏容器仍保持原策略。后续更新和停止时也使用相同的两个 `-f` 参数。

```sh
docker compose -f docker-compose.yml -f compose.selinux.yml up -d
```

## 下载源与缓存

打开「设置 → 下载源」。自动模式在地区为 CN 时优先使用 BMCLAPI，其他地区使用官方源。手动指定优先。镜像失败时尝试原站，429 限流会按 Retry-After 暂停该来源，未提供时默认等待一分钟。页面显示缓存占用、本次面板运行期间的最近回退和限流信息。

| 资源                                  | 当前行为                                                                                                                                                                                                                                                                 |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Minecraft 版本清单、Fabric 加载器列表 | 按源缓存。镜像失败时回退官方。                                                                                                                                                                                                                                           |
| NeoForge、Forge 构建列表              | 镜像读取 Maven XML。官方 NeoForge 读取 JSON。Forge 推荐标签取自官方。                                                                                                                                                                                                    |
| 固定版本原版服                        | 支持 1.18 至 1.29 和年份版本的正式版本号。核对版本 JSON 和服务端 JAR 的 SHA-1 后，以只读文件交给 itzg 的 CUSTOM 入口，保留原版系列及面板内的原版类型。                                                                                                                   |
| 固定 Forge、NeoForge                  | 优先使用校验后的本地安装器，预取安装清单中有摘要且路径匹配的 Maven 依赖。NeoForge 26.1.2.116、26.3.0.119 和 26.4.0.28-beta 内置已核对的 SHA-256。国内模式下，其他版本先读取官方 SHA-1，无法获取时尝试从 CreeperHost Maven 取得 SHA-256。两者均失败时交由原生安装器处理。 |
| LittleSkin 和自定义认证               | 自动下载固定版本的 authlib-injector，使用发布方 SHA-256 校验。                                                                                                                                                                                                           |
| Fabric 服务端                         | 固定游戏版本时预取经校验的原版服务端文件，沿用 Fabric 官方启动器。自定义启动器和手工指定的游戏 JAR 保持原配置。                                                                                                                                                          |
| Quilt 加载器版本                      | 主接口失败时查询 Quilt 官方 Maven 元数据，安装器仍由 itzg 调用。                                                                                                                                                                                                         |
| 整合包和模组平台                      | 保留原站授权、版本固定和校验逻辑。单独安装 Modrinth、CurseForge 文件时按项目和版本查找已有文件，重新核对发布方摘要后复用。整合包内的依赖仍可能由第三方安装器直接访问原站。                                                                                               |

点击启动后，容器先启动，再进行国内源下载与外置认证组件校验。面板将进度写入原有容器控制台，随后交给 itzg 启动脚本。已有容器需要重建一次才能使用此流程。拉取 Docker 镜像和创建时单独添加模组仍沿用面板原有流程。启动超过 10 分钟后，近期有已完成的下载或仍在写入模组文件时继续显示启动中。

如需使用预下载，请同时选定 Minecraft 和加载器的具体版本。动态版本、手动指定安装器、无法校验的安装资源和未覆盖的依赖仍交由镜像处理。源设置对后续面板请求和新建或重建容器生效。不会接管容器内所有 HTTPS 流量。

从 Modrinth 固定版本整合包开服时，国内预下载优先读取校验后的完整索引，其他安装路径尝试读取包首的索引（最多 128 KiB），按项目的服务端兼容性跳过仅客户端可用的文件。读取不到索引时尝试按已固定的依赖版本和发布文件名匹配。安装和已安装文件的清单管理由 itzg 完成。预下载会读取当前 itzg 镜像的默认规则，跳过匹配的排除项。手动设置的 `MODRINTH_FORCE_INCLUDE_FILES` 优先。复杂 Java 正则和自定义规则文件交由原安装器处理，可能有额外预下载。覆盖目录的排除项填写在 `MODRINTH_OVERRIDES_EXCLUSIONS` 中。检查已安装的整合包时，`MODRINTH_IGNORE_MISSING_FILES` 列出允许缺失的路径模式，不能忽略网络错误。上传 `.mrpack` 和从模组向导创建时也会跳过能明确识别的客户端项目。MSM 还会检查覆盖目录内的模组。仅客户端的证据包括 Fabric 环境声明、平台按摘要返回的项目兼容性，以及本实例最近一次崩溃报告明确指向的客户端类缺失。最后一项只在文件与原归档一致且未被修改时生效。国内模式的 Modrinth 原生安装会在下次启动时将匹配的旧文件改为 .jar.disabled，保留原文件。

使用中国地区自动模式或选择 BMCLAPI 时，固定版本的 Forge、Fabric 和 NeoForge Modrinth 整合包会从清单识别游戏与加载器版本。MSM 按文件摘要复用下载缓存、模组库和已有实例中的同一模组。可在设置中填写自己的 HTTPS 静态文件镜像地址，它应提供与 MSM 缓存相同的 `<摘要>.jar` 文件，摘要采用发布平台提供的 SHA-512 或 SHA-1。镜像可留空。外部地址使用有校验值的公开文件，支持时尝试 [MCIM](https://www.mcimirror.top/)，失败后回退原站。部分文件会被镜像重定向到原站。支持断点续传的源可复用未完成的下载。通过面板固定了项目和文件的 CurseForge 整合包可通过 CF_MODPACK_ZIP 和 CF_DOWNLOADS_REPO 交给原生安装器。保留用户指定的安装路径。版本查询、签名链接、部分 Maven 文件以及 Fabric 启动器仍需访问上游。单独添加的 CurseForge 文件仅在公开地址为 `edge.forgecdn.net` 且带校验摘要时尝试镜像。

游戏容器内的 Python 3 只在安装整合包期间临时监听容器回环地址，让 mc-image-helper 读取校验后的文件和临时索引。无需宿主机 Python、外部代理端口或导入 CA。缺少 Python 3 时沿用原安装流程。原始整合包保持不变。

下载文件按摘要存储，缓存命中时重新校验。镜像缺失、下载中断或节点异常时可在冷却后重试，已完成的文件可以复用。缓存中的 JAR 可能正被容器只读挂载，直接清空会使容器下次启动失败。迁移时一并保留缓存和数据目录，路径变化后重建实例。不要将数据库、密钥、存档或日志提交至 Git。

### 通过 MSM 识别整合包

在新建向导选中 Modrinth 或 CurseForge 的具体版本后，选择「仅按清单开服」可直接读取已缓存的清单或通过 HTTP Range 读取归档中的索引。此模式不提取 overrides 目录，包内独有的模组、配置和脚本不会安装。源站不支持分段时，可上传清单或选择完整归档。请勿把仅按清单开服当作完整复现整合包。

国内模式下直接创建受管理的整合包时，MSM 会检查大型归档的文件目录。确认没有服务端需要的覆盖文件时，会从清单生成临时小包交给原生安装器。存在覆盖文件或无法确认目录完整性时，仍需取得原归档。

如需挑选模组并使用原包配置，点击「查看开服模组清单」。MSM 会取得所选版本的归档，核对摘要，用与上传文件相同的接口识别清单，并显示可以勾选的模组。按清单创建后，模组由 MSM 单独管理。如需原生整合包升级功能，直接使用整包创建。清单模式下要保留归档中的配置和脚本，请勾选应用覆盖文件。

新建向导和已有实例的模组导入都支持 `modrinth.index.json`、`manifest.json`、`.mrpack` 以及 CurseForge 导出包。单独上传 JSON 时无需重新下载主包。CurseForge 的项目和文件 ID 通过面板已配置的 API 密钥批量查询，作者禁止自动分发的文件需要手动补齐。

### 仅用清单准备环境

国内模式会先按清单的 SHA-1 批量查询 Modrinth 版本，按摘要选择确切文件，复用 MSM 模组库，最后按清单文件名组装。找不到匹配项时，仍可使用清单中有摘要、受支持的公开文件地址。MCIM 可能重定向到原站，最终主机以实际下载记录为准。较大的公开 Modrinth CDN 文件在支持 Range 时最多同时下载四个分段，拼接后校验完整摘要。大型 Modrinth 包优先取包头、包尾，提前解析可用索引。只有平台确认版本和摘要的依赖才会提前缓存。完整包通过校验后才应用配置和安装计划。

仅准备文件时，可以用面板镜像执行下面的命令。将 `modrinth.index.json` 放到当前目录。示例从目标游戏镜像读取默认过滤规则，请按整合包选择对应的 Java 标签。最后一个参数可追加整合包的 Modrinth slug，以启用该包专用规则。输出子目录 `prepared` 必须是新目录。

```sh
docker run --rm --entrypoint cat itzg/minecraft-server:java17 /image/modrinth-exclude-include.json > image-rules.json
mkdir -p output
docker run --rm --user "$(id -u):$(id -g)" \
  -v "$PWD/modrinth.index.json:/index.json:ro,z" -v "$PWD/image-rules.json:/rules.json:ro,z" \
  -v "$PWD/output:/out:z" "${PANEL_IMAGE:-ghcr.io/qglint/minecraft-server-manager-cn:latest}" \
  node scripts/prepare-environment.js /index.json /out/prepared /rules.json
```

使用 CurseForge 清单时，将示例中的输入文件换成 `manifest.json`，并向容器传入 `-e CF_API_KEY`。可选模组默认跳过，受限或无法核实的必选文件列入缺失报告。

命令使用独立数据目录，无需挂载 Docker 套接字，也不会开服。输出中的 `servers/environment/` 存放模组与预取的依赖，`boot/` 存放安装器和暂存文件。查看 `report.json` 中的匹配、过滤、缺失数量和 `downloads.jsonl` 中的逐文件来源、时间与速度。返回码 2 表示有清单条目未处理、下载缺失或游戏核心文件缺失。清单不包含整合包归档中的 `overrides`，也无法替代加载器安装过程。Fabric 启动器和其余未预取的依赖仍需安装。请勿将包含数据库和密钥的整个输出目录分享给玩家。

## 玩家清单与从清单开服

从压缩包或清单创建后，面板会进入控制台。下载在首次启动期间执行，完成后再启动游戏。可在「模组 → 导入报告」查看失败或需要手动下载的文件。下载失败时面板保留导入文件，重新启动可重试。成功后会删除暂存的归档。

1. 「模组 → 服务端模组列表」管理服务器实际安装的文件。「玩家模组列表」合并已启用的双端模组和从 Modrinth 清单、包内 JAR 识别出的仅客户端模组。CurseForge 文件按 SHA-1 匹配 Modrinth 上的同一文件，确认仅客户端可用后才自动分离。匹配失败时保留原安装规则。取消勾选并保存只影响玩家导出。
2. 旧实例或另有客户端包时，点击「添加或替换玩家补充清单」，上传同一游戏版本和加载器的 `modrinth.index.json`、`.mrpack`、CurseForge `manifest.json` 或 ZIP。此操作只读取清单，不会把文件装到服务器上。相同项目优先保留服务器已安装的版本。可随时移除补充清单。
3. 点击「玩家清单 (.mrpack)」进入邀请页，选定玩家可连接的地址，点击下载客户端整合包。
4. 玩家把 `.mrpack` 拖进支持 Modrinth 格式的 PCL 或 HMCL，也可通过启动器的导入菜单安装。清单写入已安装的 Minecraft、加载器版本、模组下载地址和校验值，附带多人游戏服务器地址。外置认证仍需在启动器中设置。
5. 面板按文件摘要匹配 Modrinth 上可公开下载的版本，跳过明确仅服务端使用的模组。无法匹配的文件名列入包内 `MSM-manual-mods.txt`。请核对后按需补装。清单不包含模组本体、世界、服务端配置或原整合包的客户端配置文件。
6. 反过来，在新建服务器向导的压缩包导入入口上传 `.mrpack` 或其中的 `modrinth.index.json`。核对识别出的 MC 版本和加载器，展开模组清单调整选项。仅客户端项目会跳过，版本或加载器不匹配的项目默认不选，未核实的项目请手动确认。单独的 JSON 不含覆盖文件。

## 玩家认证

在创建向导或已有实例的「设置 → 配置 → 玩家认证」中选择模式。已有实例保存后应用更改并重建容器。切换认证服务可能改变玩家 UUID，请先备份存档、白名单和管理员名单。

- **Microsoft / Mojang** 使用官方在线认证。
- **LittleSkin** 自动使用 `https://littleskin.cn/api/yggdrasil`，不需要打开高级选项。玩家要在启动器使用相同的认证服务。
- **自定义 Yggdrasil** 填写 HTTPS API 根地址，不能填写账号密码、查询参数或 JVM 参数。
- **离线模式** 关闭身份校验，玩家可能冒用他人的名称。

外置认证保持 `ONLINE_MODE=true`，自动以只读方式挂载 authlib-injector 1.2.8，并在已有 `JVM_OPTS` 后添加一次 Agent 参数。下载或校验失败会阻止生成错误的认证容器。不要同时手动加载同一个 Agent。已有手工配置会保留，迁移前请移除旧的 authlib-injector 参数。面板不会自动关闭安全档案校验。自定义服务需确认是否支持当前版本的玩家密钥和签名聊天。

## 性能与资源

从侧栏进入「性能与资源」。管理员可以看到面板所在机器的 CPU 和内存用量。宿主机 CPU 按整机百分比显示，游戏容器 CPU 按单核百分比显示，使用多个核心时可以超过 100%。Linux 内存用量按总量减去可用内存计算。若面板和 Docker 运行在不同机器上，宿主机数据仍来自面板所在机器。页面在前台约每 2 秒刷新一次。面板下载速度按每台服最近 5 秒收到的文件数据计算，断点前缀和磁盘缓存命中不计入。下载来源的箭头表示从镜像跳转到了实际传输节点。游戏服带宽从 Docker 的网卡计数计算，接收 ↓ 和发送 ↑ 包含玩家连接、安装器等所有容器网络流量。刚启动、计数重置或样本过期时显示横线。

有设置权限的用户可以同时调整多个可见实例的 CPU、Java 堆和容器内存上限。CPU 核心数可用小数，0 表示不限。容器上限必须大于 Java 堆，并为系统和其他服务预留内存。可单独保存或点击「保存更改」逐台保存，失败的行会保留输入并显示错误。保存不会重启服务器。拥有电源管理权限时可以逐台确认重建，重建会同时应用该实例的其他待生效配置。

## 单开与多开

管理员可以点击顶栏语言选择器左侧的「单开 / 多开」切换。切到单开时，若有多台服在运行，点击要保留的服务器卡片，确认边框高亮后提交。没有运行中的服务器或只有一台时直接切换。已就绪的服务器先执行 `save-all flush`，随后正常停服。保留的实例也会短暂重启以应用端口和内存配置。正在下载的实例停服会中断本次安装。

单开时同时只运行一台游戏服，对外使用 25565 端口。默认给宿主机保留总内存的八分之一，至少 1 GiB。剩余部分作为容器内存上限，其中 80% 作为 Java 最大堆，按需使用。管理员手动启动另一台时会先弹窗，可切换到多开并启动两台服，或保存并关闭当前服后启动所选服。取消不会提交切换或排队启动。切换多开需要短暂重启当前服，以恢复原端口及内存配置。切回多开时恢复各实例原来的端口和内存配置，已停止的服务器需手动启动。切换时重建容器会一并应用待生效配置。

## 存档与备份

在实例的「世界」页可以下载、复制和重命名存档。导入时选择并排安装可保留旧存档。切换前请停服，激活目标世界后再开服。切换世界会沿用实例的加载器、模组和配置，跨版本或整合包迁移前请备份并检查兼容性。

新实例默认每天按面板时区在 02:00 至 05:59 之间的一个固定时间自动备份。在「计划任务」查看和修改每台服的时间。默认每服分别保留最近 10 份定时备份、20 份手动备份、10 份更新前备份和 5 份恢复前备份。完整备份包含实例目录，世界库只保存世界。建议将重要备份另存到其他设备。

## 环境变量与更新

「设置 → 新建服务器的默认环境变量」由管理员设置，创建时复制。各实例的显式值优先，修改全局默认值不会批量改变已有实例。已有实例可在配置页展开「额外环境变量」，每行填写 `KEY=value`，删除一行即可取消设置。有专用控件的变量在相应栏目修改。面板负责 EULA、RCON 和容器端口等保留项。额外变量以明文存储，切勿填写凭据。克隆使用上游蓝图脱敏规则。

更新源码部署时，先备份数据并切换到已测试的目标提交，再运行以下命令。面板升级和游戏服版本升级独立进行。

```sh
docker compose -f docker-compose.yml -f compose.build.yml up -d --build
docker compose ps
docker compose logs --tail=60 panel
```

使用预构建镜像时，更新 `.env` 中的标签后执行 `docker compose pull panel` 和 `docker compose up -d --no-build`。如需回滚，恢复原代码或镜像以及对应的数据备份。仓库沿用原有 GitHub Actions 检查和 GHCR 多架构发布流程。

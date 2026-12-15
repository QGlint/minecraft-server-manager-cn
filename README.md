# Minecraft Server Manager CN

[安装脚本](deploy/install.sh) · [中文安装与配置](README.zh-CN.md) · [English](README.en.md) · [使用手册](docs/README.md) · [更新记录](CHANGELOG.md) · [反馈问题](https://github.com/QGlint/minecraft-server-manager-cn/issues)

**MSM CN** 是面向中国大陆网络环境的 Minecraft Java 版服务器管理面板。你可以在浏览器里创建服务器、按整合包清单安装模组、切换存档、管理备份，也可以同时查看主机和各个游戏实例的资源占用。

本仓库 [QGlint/minecraft-server-manager-cn](https://github.com/QGlint/minecraft-server-manager-cn) 从 [Ahmed Nefzaoui 的 Minecraft Server Manager](https://github.com/anefzaoui/minecraft-server-manager) 派生。面板使用本仓库的 CN 镜像，每台游戏服务器使用独立的 [itzg/minecraft-server](https://github.com/itzg/docker-minecraft-server) 容器。

## 从零安装

适用于 Linux x86-64 和 ARM64。准备好 Bash、curl、Docker Engine 和 Docker Compose v2。下面的命令使用 `main` 分支的安装脚本，默认拉取 `latest` 镜像并启动面板，启用中国地区、简体中文和自动选源。无需预先克隆仓库。

```bash
curl -fsSL https://raw.githubusercontent.com/QGlint/minecraft-server-manager-cn/main/deploy/install.sh | sudo bash -s -- --cn --bind 127.0.0.1
```

1. 在服务器本机打开 [http://127.0.0.1:25564](http://127.0.0.1:25564)。从其他设备管理时，可通过 SSH 转发端口，或将命令中的 `127.0.0.1` 换成服务器的局域网或 VPN 地址。
2. 创建首个管理员。若页面要求六位 PIN，请查看安装输出或在服务器上运行 `sudo docker logs --tail 100 minecraft-server-manager`。请勿公开 PIN。
3. 在「设置」中核对地区、时区和下载源，随后新建实例。面板端口默认是 `25564`，游戏端口从 `25565` 开始分配。

> 面板可以通过 Docker 套接字管理宿主机。请限制管理入口的访问范围。省略 `--bind` 时安装脚本默认监听所有 IPv4 地址。

### 通过 Tailscale 访问面板

在已连接 Tailscale 的服务器上，可以改用以下命令。它只将面板端口 `25564` 绑定到本机的 Tailscale IPv4 地址，游戏端口保持原样。如果没有取得地址，安装不会继续。

```bash
TS_IP=$(tailscale ip -4) && [ -n "$TS_IP" ] && \
  curl -fsSL https://raw.githubusercontent.com/QGlint/minecraft-server-manager-cn/main/deploy/install.sh | sudo bash -s -- --cn --bind "$TS_IP"
```

安装及升级时请使用相同的 `--bind` 参数。也可以直接指定宿主机地址，例如 `--bind 192.168.1.100`。

### 选择安装方式

| 需要                         | 做法                                                                                                                    |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| 自定义安装目录和端口         | 在上面的命令末尾追加 `--dir /srv/msm --port 25564`。默认目录为 `/opt/msm`。                                             |
| 固定面板版本                 | 追加 `--tag v0.15.5`（示例）。不指定时默认拉取 `latest`。                                                               |
| 使用国际模式                 | 省略 `--cn`，在面板中选择实际地区。如需始终使用原站，请选择「官方源」。                                                 |
| 先检查配置再启动             | 追加 `--no-start`。检查安装目录中的 `.env` 和 `docker-compose.yml` 后，在该目录运行 `sudo docker compose up -d panel`。 |
| 使用已有 Docker 环境         | 追加 `--skip-docker`。若 Docker 不可用，脚本会退出。默认情况下脚本会尝试安装 Docker。                                   |
| 手动部署、离线导入或本地构建 | 参阅[中文部署指南](README.zh-CN.md)。                                                                                   |

脚本优先拉取 `ghcr.io/qglint/minecraft-server-manager-cn:latest`。如果拉取失败，依次尝试本机同标签镜像、最新发布的离线镜像和从 `main` 源码构建。缓存镜像可能较旧，`main` 可能包含尚未发布的改动。指定版本后，备用下载也只使用该版本。国内模式下的游戏文件下载源和 Docker 镜像仓库分别配置。

### 游戏服务器 Docker 镜像源

管理员可在「设置 → 下载源 → 游戏服务器 Docker 镜像源」选择自动、Docker Hub、GHCR、DaoCloud，或填写可信的 Docker Hub 镜像站域名。中国地区的自动模式会优先复用本机镜像，缺少镜像时依次尝试 DaoCloud、GHCR 和 Docker Hub。镜像同步可能延迟。[查看仓库优先级和自定义示例](README.zh-CN.md#游戏服务器-docker-镜像源)。

## 如何选择整合包安装方式

| 你的目标                             | 面板操作                                                    | 会取得哪些文件                                                                                 |
| ------------------------------------ | ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| 按清单快速组装服务端                 | 在新建向导选定版本，点击「仅按清单开服」                    | 读取缓存或远程索引，按清单下载所选模组。无法单独取得索引时会提示你，不会自动改为下载完整归档。 |
| 已有清单文件                         | 导入 `modrinth.index.json` 或 CurseForge 的 `manifest.json` | 直接解析版本和文件列表，无需重新下载原包。                                                     |
| 保留整合包作者的配置、脚本和内置模组 | 直接创建受管理的整合包，或导入完整归档并应用覆盖文件        | 国内模式会检查大型归档目录。若服务端需要包内文件，或目录无法确认，则获取完整归档。             |

**仅用清单可能缺少玩法内容。** 例如作者直接放进 `overrides/mods` 的 JAR 不一定出现在发行平台的依赖列表里。需要完整复现时，请保留覆盖文件。使用 CurseForge API 需配置密钥，作者限制自动分发的文件仍需手动提供。

MSM 对 Forge、Fabric 和 NeoForge 整合包按清单固定版本，优先复用校验通过的本地文件。下载时可在实例控制台查看进度、实际主机和回退原因。BMCLAPI 和 MCIM 的覆盖范围不同，镜像也可能重定向到原站。以最终传输主机为准。

从压缩包或清单创建时，创建完成后会进入控制台。首次启动期间 MSM 下载模组，完成后再启动游戏。下载失败可在「模组 → 导入报告」查看详情，重新启动会重试。

## 这个分支提供什么

- **语言和认证**　顶栏和设置页可切换简体中文、英文。创建或编辑实例时可选 Microsoft / Mojang、LittleSkin、自定义 Yggdrasil 或离线模式。外置认证保持在线校验。
- **单开和多开**　顶栏可切换模式。单开时使用 `25565`，按主机总内存计算上限并预留系统内存。多台正在运行时可选择保留哪台，其他实例先保存再停服。
- **性能与资源**　查看主机和各实例的 CPU、内存、下载速率与网络流量，调整实例资源限制。
- **存档与备份**　同一实例可以切换世界。新实例默认每天自动备份，具体时间与保留策略可在「计划任务」中查看。
- **玩家环境**　在「模组 → 玩家模组列表」勾选双端和仅客户端模组，也可添加一份补充清单。保存后通过「玩家清单 (.mrpack)」导出供 PCL、HMCL 导入的文件。未识别的文件会单独列出，玩家仍需配置对应的认证服务。

## 启停与重装

使用脚本默认目录时，在服务器上按需运行以下命令。最后两行分别用于停止和启动面板。

```bash
cd /opt/msm
sudo docker compose ps
sudo docker compose logs --tail 60 panel
sudo docker compose stop panel
sudo docker compose up -d panel
```

**重装前先备份。** 在面板中保存并停止游戏实例，再停止面板。备份安装目录中的 `.env`、`docker-compose.yml` 和 `DATA_DIR_HOST` 指向的整个目录，包括隐藏的 `.secret-key`、数据库、世界和备份。只停止或移除面板不会移除独立的游戏容器。

要验证从零安装，请使用空数据目录，确认旧面板和实例没有占用相同容器名或端口。若要验证首次下载速度，请勿复制旧下载缓存。重复运行安装脚本会保留已有 `.env`，配置变化时将旧 Compose 文件另存为 `docker-compose.yml.bak`。升级前请记录自定义参数。

## 原项目、作者与致谢

| 项目                                                                                                                                     | 作者与贡献                                                                                                                                                                                                                               |
| ---------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Minecraft Server Manager](https://github.com/anefzaoui/minecraft-server-manager)                                                        | [Ahmed Nefzaoui（anefzaoui）](https://github.com/anefzaoui) 发起并维护的上游面板。感谢 Matt VerLee、doubleangels、pharomwinters、OwenWright8 等[上游贡献者](https://github.com/anefzaoui/minecraft-server-manager/graphs/contributors)。 |
| [Minecraft Server Manager CN](https://github.com/QGlint/minecraft-server-manager-cn)                                                     | [QGlint](https://github.com/QGlint) 在本分支做了中国大陆网络适配的扩展。                                                                                                                                                                 |
| [docker-minecraft-server](https://github.com/itzg/docker-minecraft-server) 与 [mc-image-helper](https://github.com/itzg/mc-image-helper) | [Geoff Bourne（itzg）](https://github.com/itzg) 与社区贡献者提供游戏镜像和安装工具。                                                                                                                                                     |
| [BMCLAPI](https://bmclapidoc.bangbang93.com/) 与 [MCIM](https://www.mcimirror.top/)                                                      | 感谢 bangbang93、MCIM 团队及镜像节点维护者。                                                                                                                                                                                             |
| [LittleSkin](https://littleskin.cn/) 与 [authlib-injector](https://github.com/yushijinhun/authlib-injector)                              | 感谢 LittleSkin 团队、yushijinhun 与相关贡献者提供外置认证服务和工具。                                                                                                                                                                   |
| [PCL](https://github.com/Meloong-Git/PCL) 与 [HMCL](https://github.com/HMCL-dev/HMCL)                                                    | 感谢 [龙腾猫跃](https://github.com/Meloong-Git)、[Yuhui Huang（huanghongxun）](https://github.com/huanghongxun) 与各自的社区贡献者。整合包和下载流程的设计参考了这两个启动器。                                                           |

本分支沿用 [MIT 许可证](LICENSE)。第三方镜像、服务、模组与整合包遵循各自的许可与分发规则。CN 分支的问题请提交到[本仓库 Issues](https://github.com/QGlint/minecraft-server-manager-cn/issues)。

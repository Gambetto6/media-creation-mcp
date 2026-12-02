# 给安装 Agent 的说明

先读 README 客户端表，只安装用户要求的客户端。不要以 Codex 配置宣称官方 ChatGPT 已可用。

1. 确认 Node.js ≥22。离线包带依赖；源码包没有 `node_modules` 时执行 `npm ci --omit=dev --ignore-scripts`。不要运行旧双击脚本，它们仅安装旧 Grok 插件。
2. 本地接入运行 `node <本包绝对路径>/media-creation-mcp.mjs`。修改配置前读取并备份，保留已有服务器和设置。各 stdio 客户端使用独立的 `MEDIA_MCP_DATA_DIR`，更新保留原目录。
3. 用户在本地终端或私有客户端设置中提供 `MEDIA_API_KEY`，多把用 `MEDIA_API_KEYS`。不要要求把密钥发进聊天，不要在命令输出、回复、日志、项目配置或 Git 中展示密钥。
4. Claude Desktop／第三方按 README JSON 配置；Claude Code 使用 MCP 注册命令或私有配置；Codex 使用自己的 MCP 配置。替换真实绝对路径，Windows 正确转义 JSON 路径。
5. 官方 ChatGPT 使用已部署的 HTTPS MCP＋OAuth，或用户已有权限的 Secure MCP Tunnel。本包不会自行部署服务或创建 OpenAI 隧道；没有可用入口时如实告知，不写 Codex 配置冒充完成。
6. 只读验证：客户端发现五项工具（远程接入为七项），调用 `list_media_models` 核对模型和别名。不要为测试生成图片／视频；需用户明确要求并确认模型、张数／时长和预算后才做真实生成。
7. 汇报实际配置的客户端、只读结果及未验项，必要时重开客户端。每项创作使用唯一 `operation_id`，断线后查询原 `task_id`，不能换号重提。
8. 素材以 `list_media_models.inputs` 为准。多图使用 `reference_images`，视频首帧使用 `image`；ChatGPT 附件用 `image_file`／`reference_files`；其他远程客户端用 `create_upload_link` 让用户上传后传 `upload:` 引用。rc.4 的视频编辑默认关闭，不能为了安装或验收修改源码绕过上游编辑端点不可用的保护。下载候选包不等于公网入口已更新。

撤销安装只删除本次新增的 `media-creation` 配置，不改其他服务器。不得自动删除数据目录：那会丢失作品、任务和幂等记录。

长片使用 `prepare_story_shot` 生成参数。让 Agent 将 `next_shot_context` 保存到项目文件，每一镜传回相同人物与基准图。网页项目／素材不自动跨端同步；统一配音和剪辑仍在网页或本地工具完成。

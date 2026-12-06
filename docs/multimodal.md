# 本地多模态附件

目标：用户在消息里引用本地文件，CLI 把文件纳入这一轮对话。实现对齐上游 `deepseek-harness` 的 attachment 架构：`ctx.attachments` 是接缝，`@zz-agent/attachment-local` 是本地提供者；图片归一化后按模型能力发送原生图片块或文本占位，普通文件按原字节存为只读副本，模型拿到句柄后用 `read_file` 按需读取。整个流程不经过上传服务，文件只落在本机。

## 用法

三种写法等价，可混用：

```bash
zz-agent -p "@./photo.png 这张图里有什么？"
zz-agent -p "file:///home/me/report.txt 总结一下要点"
zz-agent -p "看看 [截图](file:///home/me/shot.png) 里的报错"
```

带空格的路径用引号：

```bash
zz-agent -p '@"./my photo.png" 描述这张图'
```

只识别显式引用（`@`、`file://`、Markdown 本地链接），不猜测裸路径，避免把普通文本误当文件。`@scope/pkg` 这类不存在的写法会原样保留。

TUI 里也可以先暂存、再随下一条消息一起发送：

```text
/attach ./photo.png ./report.txt    # 含空格的路径用引号
/attachments                        # 查看待发送附件
/attachments rm 2                   # 按序号移除
/attachments clear                  # 全部清空
/attachments gc                     # 清理未被会话引用的旧附件
```

`/attach` 只入队不发送，命令本身不会消耗暂存列表；下一条真正的消息会把清单行放在正文前面。`/new` 和 `/clear` 会一并清空暂存列表，已存副本仍留在附件目录。

## 架构

```text
用户引用 @path / file:// / [x](file://)
        │
        ▼
apps/cli/src/tui/attachments.ts
        │  ctx.attachments.saveImage / saveFileStream
        ▼
packages/plugins/attachment-local（LocalAttachmentStore）
        │  <home>/attachments/v1
        ▼
ImageBlock / FileBlock
        ├── 图片：provider 原样收到 normalized bytes
        └── 文件：chat.ts 投影成 fileHandleText，模型用 read_file 读取
                └── PDF / DOCX / Markdown / 纯文本 → documents/extract.ts
```

- 接缝在 `@zz-agent/core/attachment`，类型来自 vendored `@deepseek-ai/dsh-attachment`；CLI 只依赖接缝。
- `attachment-local` 按上游布局实现内容寻址存储；`saveImages`、`saveFileStream`、`readImage`、`readFileStream`、`fileHostPath` 等行为与上游 provider 一致。
- 文件字节永远不会进入 provider 请求；模型只看到文件名、字节数、摘要和本地只读路径。
- `read_file` 工具通过同一个 `ctx.attachments` 读取，并在返回前校验 sha256 与字节数。它只接受 `attachments/v1/files` 下的路径，避免模型借句柄读取任意本地文件。

## 处理方式

| 类型 | 识别方式 | 送给模型的内容 |
| --- | --- | --- |
| PNG / JPEG / WebP / GIF | 文件头 magic bytes | 先归一化成 8-bit sRGB/sRGBA 单帧图片，再以原生图片块发送（Anthropic `image/base64`，OpenAI `image_url` data URI） |
| PDF / DOCX / Markdown / 纯文本 | 扩展名；PDF 另看 `%PDF-`，无扩展名的 ZIP/OLE 也识别 | 原字节存为只读副本；`read_file` 调用 `documents/extract.ts` 抽取文本后返回 |
| 其他所有文件（压缩包、二进制等） | 不做类型白名单 | 按原字节存为只读副本；模型收到 `fileHandleText` 句柄，用 `read_file` 按需读取 |
| 二进制内容 | `read_file` 读到 NUL | 返回“是二进制文件，不能按文本读取”，不返回乱码 |

图片不依赖扩展名，改扩展名不会改变类型判断。图片的归一化在写入时完成：按 EXIF 方向旋转、去除元数据、限制总像素与长边、在 85/75/60 质量阶梯中选第一个不超过 4 MiB 的 JPEG/WebP 输出；带透明的图保留 alpha。原图不会被修改。

文档抽取按需发生：文件进入 store 时仍是原字节，只有模型对句柄调用 `read_file` 才解析。PDF 支持无压缩和 `FlateDecode` 内容流，读取 `Tj` / `TJ` / `'` / `"` 文本操作符；DOCX 直接读 ZIP 里的 `word/document.xml`，保留段落、制表符、换行和表格单元格；Markdown 与纯文本按 UTF-8 解码并统一换行。没有引入 LibreOffice / Poppler 等原生依赖。

已知限制：

- 扫描版 PDF 没有文本层，抽不出内容；当前不做 OCR。
- PDF 里以 CID 编码且没有可用 `ToUnicode` 映射的字体，可能只抽出少量文本或空字符串；`read_file` 会明确提示没有抽取到可读文本，而不是返回乱码。
- `.doc`（OLE 复合文档）明确拒绝，并提示另存为 `.docx`；加密文档同样会报告无法抽取。
- DOCX 只读正文 `word/document.xml`，不读页眉页脚、批注、脚注和嵌入对象。

## 清单行

消息里保留一行紧凑清单，作为会话的一部分：

```text
📎 photo.png (23.4 KB) [image:sha256:ab12… 23940B]
📎 report.docx (1.2 MB) [file:sha256:cd34… 1258291B]
```

清单行不包含宿主路径；`/resume` 或再次发送时按 `sha256:` 重新解析。图片会从本地对象重新探测宽高和媒体类型，文件会按字节数重建引用。即使原文件后来被移走，已存副本仍然可用。

## 本地存储

默认根目录是 `$ZZ_AGENT_HOME/attachments/v1`；未设置 `ZZ_AGENT_HOME` 时是 `~/.zz-agent/attachments/v1`。

```text
attachments/v1/
  objects/<2>/<sha256>            # 归一化后的图片对象
  file-objects/<2>/<sha256>       # 逐字节保存的原文件
  files/<2>/<sha256>/<filename>   # 只读硬链接别名，fileHandleText 指向这里
```

- 对象以内容哈希命名，同一文件重复引用只存一份；提交使用临时文件 + fsync + 硬链接，读完对象后再校验 sha256 和字节数。
- 别名是只读硬链接，文件名经过净化（去除分隔符、控制字符和 Windows 保留名），模型和用户看到的是真实文件名。
- 图片对象权限为 0400；文件对象同样不可写。
- 容量按 canonical object 计算，同一对象的多个别名不会重复计数；默认上限 2 GiB。
- `/attachments gc` 以“所有已保存会话 JSON 里出现的 `sha256:` + 仍在暂存列表里的附件”为 keep set，删除未被引用的对象和别名。新对象有 24 小时保护窗口；但容量压力可以提前删除新近的未引用对象，被会话或暂存列表引用的对象永远不会被删。
- 清理后仍超过上限时会明确提示；此时需要删除旧会话再清理，或者调大上限。
- 发布新对象前会检查容量：超过上限直接拒绝写入并提示 `/attachments gc`；相同内容已存在时属于去重命中，不增加字节，仍然允许。

容量与保留窗口可在挂载时通过配置覆盖，CLI 也读取环境变量：

```bash
ZZ_AGENT_ATTACHMENT_MAX_BYTES=4294967296        # 4 GiB；0 表示不限制
ZZ_AGENT_ATTACHMENT_GC_GRACE_MS=86400000        # 24h
```

## 限制

| 限制 | 默认值 | 覆盖方式 |
| --- | --- | --- |
| 单张源图片 | 50 MiB | `LocalAttachmentStore.Config.maxImageBytes` |
| 单条消息图片数 | 20 | `maxImagesPerMessage` |
| 单条消息图片总量 | 200 MiB | `maxMessageImageBytes` |
| 单张源图片像素 | 64,000,000 | `maxImagePixels` |
| 单张源图片边长 | 65,535 px | `maxImageDimension` |
| 归一化总像素预算 | 2048×2048 | `normalizedImageMaxPixels` |
| 归一化长边 | 8192 px | `normalizedImageMaxDimension` |
| 归一化字节目标 | 4 MiB | `normalizedImageMaxBytes` |
| 单个普通文件 | 无应用层上限（流式落盘） | — |
| 附件存储总容量 | 2 GiB | `ZZ_AGENT_ATTACHMENT_MAX_BYTES` / `maxStoreBytes` |
| 未引用对象保留窗口 | 24 小时 | `ZZ_AGENT_ATTACHMENT_GC_GRACE_MS` / `gcGraceMs` |
| 单次请求历史图片数 | 8 张 | `ZZ_AGENT_IMAGE_BUDGET_COUNT` |
| 单次请求历史图片总量 | 16 MiB | `ZZ_AGENT_IMAGE_BUDGET_BYTES` |
| 原生图片能力 | 按模型 id 自动判断 | `ZZ_AGENT_LLM_VISION=on/off` 或 `vision` 选项 |
| `read_file` 默认 / 最大字符 | 20,000 / 100,000 | 工具参数 `maxChars` |
| `read_file` 单次读取字节上限 | 16 MiB | 常量 `MAX_READ_BYTES` |

CLI 默认以 `LocalAttachmentStore` 的默认配置挂载；`ZZ_AGENT_ATTACHMENT_MAX_BYTES`、`ZZ_AGENT_ATTACHMENT_GC_GRACE_MS`、`ZZ_AGENT_IMAGE_BUDGET_COUNT`、`ZZ_AGENT_IMAGE_BUDGET_BYTES`、`ZZ_AGENT_LLM_VISION` 在启动时读取。需要改其他图片限制时在挂载处传配置。超过图片限制的显式引用会在消息里留下 `[附件不可用：…]`，模型会看到原因，不会静默丢弃。

## 模型侧

- Anthropic 协议：`{ type: 'image', source: { type: 'base64', media_type, data } }`。
- OpenAI 兼容协议：`{ type: 'image_url', image_url: { url: 'data:image/png;base64,…' } }`。
- 文件块统一经 `fileHandleText()` 投影成文本句柄，两条协议都不传文件字节。句柄里包含 `verbatim read-only copy saved at <path>`，模型用 `read_file` 读该路径。
- `read_file` 在 `default` / `news` 预设中注册，`chat` 预设不挂任何工具。
- 是否发送原生图片按“具体模型”而不是“协议”判断。`deepseek-chat`、`gpt-3.5`、`o1-mini`、`llama-2/3`、`qwen-turbo/plus/max` 等已知纯文本模型，以及 `ZZ_AGENT_LLM_VISION=off`，会让 provider 改发稳定文本占位，并且不读取图片字节；`gpt-4o`、`claude`、`gemini`、`qwen*vl`、`llava` 等已知视觉模型正常发送。未知模型默认按支持图片处理，避免新模型被误判。
- 每次请求在重新水合全部历史图片后应用图片预算：从最旧的图片开始标记 `offloaded`，直到数量和字节都回到预算内；最新一张即使单独超限也保留，避免当前截图被静默换成占位。被淘汰的图片由 adapter 投影成文本占位，不再读取字节。
- 上游按模型路由生成不同尺寸变体的 `readImageRequest` 尚未接入——vendored 核心的 `ImageRequestTarget` 与当前上游字段不同，provider 继承基类的“不支持”实现，每轮直接发送归一化后的存储对象。目前用请求级图片预算控制体积。

## 测试

`tests/cli-attachments.spec.ts` 覆盖引用解析、内容寻址存储、清单回放、去重、缺失文件、`read_file` 读取/截断/越界拒绝/二进制提示；`tests/cli-attach-command.spec.ts` 覆盖 `/attach` 暂存、`/attachments` 列表 / 删除 / 清空 / GC（含暂存附件保护与会话引用保护）；`tests/cli-documents.spec.ts` 覆盖 Markdown / 纯文本、DOCX、literal/UTF-16/FlateDecode PDF、`.doc` 拒绝、`read_file` 集成与截断；`tests/cli-vision.spec.ts` 覆盖模型能力判断、图片预算环境变量、旧图淘汰、两种协议的原生图/文本占位；`tests/cli-attachment-gc.spec.ts` 覆盖 canonical 字节统计、keep set、grace window、容量压力、发布前容量守卫、去重与 session 扫描；`tests/llm-anthropic.spec.ts` 与 `tests/llm-tool-calls.spec.ts` 分别验证两种协议的图片投影；`tests/cli-tool-loop.spec.ts` 验证从用户输入到 provider 请求体的完整链路（图片原生块、文件句柄且正文不外泄）。当前全量为 40 个测试文件、244 项。

## 路线图

- **P1（已完成）**：本地引用、内容寻址存储、图片归一化与原生输入、文件逐字节保存、`read_file`、会话回放。
- **P2（已完成）**：`/attach` 暂存与 `/attachments` 列表/删除；PDF / DOCX / Markdown / 纯文本按需抽取，无新增原生依赖；`.doc` 明确拒绝。
- **P3（已完成）**：按模型能力选择原生图片或文本占位；请求级图片预算与旧图淘汰。上游 route-specific `readImageRequest` 图片变体仍未接入，当前直接发送归一化对象。
- **P4（已完成）**：附件 GC、总容量上限、发布前容量守卫、`/attachments gc` 入口。项目级 `.zz-agent/uploads` 模式尚未实现，当前所有附件都在 `$ZZ_AGENT_HOME/attachments/v1`。

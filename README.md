# 旺财编辑器视图（editor）

旺财右侧的编辑器：一次显示一个文件（CodeMirror + vim 键），页头有后退、前进、刷新、地址框、未写回标记、语言服务的状态圆点、打开所在目录、预览和搜索。

它会读一切能被当成文本的东西（代码、Markdown、HTML、JSON……），按文字显示、按 vim 的方式改，改完写回磁盘。
目录的遍历归 files 插件：在那里点一个文件就是送到这里（终端里点文件链接也一样）；反过来的路是页头的打开所在目录按钮，它把当前文件所在的目录交给 files 插件。
图片、渲染后的 Markdown 与 HTML 页面归 preview 插件，页头的预览按钮把文件交给它。图片和超过 16 MiB 的文件这里不读：editor 先跳到该路径（地址框显示，页面为空），再把文件交给它。

## 配置

在 `~/.config/wangcai/init.ts` 的标签页条目里写 `config`，改完重启 App 生效：

```ts
// files 和 preview 都与编辑器有交接，两个都要在列表里。
tabs: [
  { id: 'files' },
  { id: 'editor', config: { font: { size: 13 } } },
  { id: 'preview' },
  { id: 'terminal' },
],
```

### `font`

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `family` | `Menlo, monospace` | 面板与代码的字体 |
| `size` | `12` | 代码的字号（面板文字固定 12px） |
| `lineHeight` | 编辑器默认 | 行高，按 `size` 的倍数算 |

### `fontSizes`

`config.fontSizes` 按语言 ID 设置文件字号，例如 `typescriptreact`。未设置的语言使用 `font.size`。行高按对应字号计算。

```ts
config: { fontSizes: { markdown: 13, json: 11 } },
```

数字写法让 Markdown 代码块跟随正文。用对象可以分别设置正文的 `size` 和代码块的 `codeSize`。实时预览中，代码块在渲染和块内编辑时都使用 `codeSize`。

```ts
config: { fontSizes: { markdown: { size: 13, codeSize: 12 } } },
```

## 语法高亮

文件和 Markdown 代码围栏共用 `~/.local/share/wangcai/data/editor/tree-sitter.json` 的语言表。`languages.json` 列出可离线使用的内置语法及其文件名映射。Bazel 的 `BUILD`、`WORKSPACE`、`*.bazel` 和 `*.bzl` 默认使用 Starlark 高亮。旧版生成的默认语言表会自动更新，自定义语言表由用户维护。

`names` 按相对路径末尾、完整文件名、后缀、文件名前缀的顺序匹配文件。例如 `.ssh/config` 填相对路径末尾，`CMakeLists.txt` 填完整文件名，`jsonc` 填去掉点的后缀，`dockerfile.*` 填文件名前缀。`names` 也接受 Markdown 代码围栏中的语言名。

`wasm` 填语法文件，`queries` 填高亮查询文件列表。URL 资源按地址缓存。本地资源可写相对于配置文件的路径，每次加载时重新读取。

打开文件时会自动加载所需语法。页头的语言缩写灰色表示未加载，闪动表示正在加载，蓝色表示已加载。悬停可查看完整的 Tree-sitter 语言 ID 和状态。

## 键

键就是 vim 的那一套（`@replit/codemirror-vim`）：插入模式改的是当前文件的文本。
下面这些键单独说明：

- `gd`、`gD`、`gr`：这个库没绑定（`gd` 在 Vim 里本来是跳局部声明），本插件接过来做跳转。
- `gi`（先到上次编辑处再插入）、`<C-o>`、`<C-i>`（跳转）、`<C-f>`（翻页）：库里本来就有，被本插件改成了下面的意思。
- `:w` 平时提示「文件自动写回，无需 :w」，写回遇到错误时用来重试。`<C-s>` 是空操作。

普通模式下，代码文本拿着键盘时：

| 键 | 动作 |
| --- | --- |
| `gd` | 转到定义 |
| `gi` | 转到实现 |
| `gD` | 转到类型定义 |
| `gr` | 查找引用 |

要离开这段文字、把键交回窗口，用 Ctrl+Shift+Q：这一下同时结束正在开着的插入模式，点回文字时落在普通模式。

编辑器页另有以下快捷键。`<leader>` 默认是 `<C-Space>`。

| 键 | 动作 |
| --- | --- |
| `<C-o>` `<C-i>` | 在标签页的历史里后退、前进，也就是页头的后退、前进 |
| `<C-f>` | 打开搜索面板 |
| `<leader>gp` | 在 preview 里打开当前文件，也就是页头的预览 |
| `<leader>gf` | 在 files 里选中当前文件 |

`<C-o>`、`<C-i>` 和 `<C-f>` 由编辑器页处理，焦点在输入框时交给输入框。`<leader>gp` 和 `<leader>gf` 由窗口注册，
编辑器在前台时可用，包括焦点在输入框时。全局键 `<leader>e` 可以从任意视图打开编辑器。

## 自动写回与合并

改完停手约半秒，文本就自己写回磁盘，不用按保存键。地址框右边的 `*` 表示有改动还没落盘，写回后消失；切到别的文件时
没写回的改动立刻落盘。文本和磁盘上的一样时不发写请求。

磁盘上的文件变了（别的程序改的），编辑器自动做三方合并，基准是上次读到或写回的那份：

- 两边改的不是同一处：各自的改动都留下，合并结果写回磁盘。
- 两边改了同一处：留 git 式冲突标记，`<<<<<<< 编辑器` 到 `=======` 是这里的文本，`=======` 到 `>>>>>>> 磁盘` 是磁盘的
  文本，合并结果同样写回磁盘，标记留在文件里等人处理。
- 这里没改动：直接画磁盘的那份，不再写回。

页头的刷新是重读文件并照样合并。写回失败时保留改动并弹出原因，解决后可按 `:w` 重试。

写回只写已经存在的文件：文件被删掉后，改动留在页面里，不会把文件写回来，等文件重新出现才写回。读取失败（权限、传输错误、二进制或
非 UTF-8 等）一律走通知，同一个原因只提示一次，直到读成功或原因变化；失败时没有文本可显示的页面是空的。

## 实时预览

Markdown 文件默认按实时预览打开，像 Obsidian 那样所见即所得：标题分级、加粗、斜体、删除线、行内代码、链接、列表、
任务列表、引用、表格、代码块、分隔线、图片都就地渲染。表格带边框和表头底纹，按分隔行对齐，单元格里的加粗、行内代码等照样渲染。代码块渲染成带边框圆角的盒子：围栏块命名语言时顶行在盒内、左侧标出语言，与代码之间一条水平分隔线，没命名时首末围栏行都隐藏、盒从首代码行开始；缩进块整块画盒；行号在盒外；代码带语法高亮，仍是可选可改的文本，鼠标拖选跨多行、复制照常。

光标所在的那一行还原成源码，方便照着改；其余行读起来就是排好版的文档。光标或选区落在代码块里时整块切回原始源码（围栏可见、无盒无高亮），移出后自动变回渲染形式，j/k 与方向键照常逐行扫过。表格整块处理：光标进入表格区域时整张表还原成源码、渲染网格隐藏，移出后自动变回渲染版本、源码折叠，j/k 与方向键仍能逐行扫过。任务列表的勾选框点一下就改文件里的 `[ ]`／`[x]`。
渲染后的本地路径链接和 HTTP(S) 链接可以点击。本地路径按当前文档所在的目录解析。

页头的切换按钮（刷新右边）在实时预览和源码之间切换；源码模式就是普通的 vim 编辑加语法高亮。非 Markdown 文件没有这个按钮。

预览开着时，页面右缘有一条分隔条，拖动它（或聚焦后按左右方向键）调整渲染宽度，选择会记住；切到源码再切回来，宽度还在。

## 搜索

工作区连接后，可以从空白编辑器的页头或用 `<C-f>` 打开搜索。直接打字是在工作区的路径里找文件（整条相对路径都参与匹配），
前面加 `>` 是在工作区内容里搜，选中结果就跳过去。`--` 之后的部分原样交给 rg，用它过滤范围：
`main -- -g '*.ts'` 只列 `.ts` 里名字模糊匹配 `main` 的，`>token -- -t rust` 只在 rust 文件里找 `token`。

`@` 按层级显示当前文件的声明，包括类型、命名空间、函数、常量和成员；普通变量不列，函数和常量内部不展开。
输入名称过滤时，保留命中的声明及其祖先，选中后跳到对应位置。

## 语言服务

`config.lsp` 按语言 id 配置，例如 TSX 文件使用 `typescriptreact`。设为 `false` 可以关闭该语言的服务，其余各项见下表，
没写的沿用默认值。

服务在文件所在的机器上启动，项目根取文件所在工作区的目录（工作区就是终端所在的目录）；文件不属于任何工作区，或者和工作区
不在同一台机器上时，才从文件所在目录往上找最近的标记文件或 `.git`。机器、项目根、可执行文件、参数和下面这些设置都相同时，
各文件共用一个进程，例如同一项目中的 C 和 C++ 文件共用 `clangd`。

| 键 | 作用 |
| --- | --- |
| `command` | 整条命令（含参数），覆盖默认命令 |
| `markers` | 没有工作区时找根用的标记文件；写了 `root` 就不找 |
| `root` | 显式的项目根，相对工作区目录（没有工作区时相对文件所在目录）或绝对路径；优先于 `markers` |
| `env` | 追加给服务进程的环境变量 |
| `exclude` | 不起服务的路径 glob：`*` 不跨 `/`，`**` 跨 `/`，整条绝对路径参与匹配，写到目录就包含它下面的一切 |
| `initializationOptions` | 作为 `initialize` 的 `initializationOptions` 发给服务；Java 文件会补上 `settings.java.import.gradle.java.home`，取自 `gradle.properties` 的 `org.gradle.java.home`（用户级优先），已写过的键不动 |
| `settings` | 服务初始化后发一次 `workspace/didChangeConfiguration` |
| `diagnostics` | 是否显示诊断，默认 `true` |
| `timeout` | 单次请求的时限（毫秒），默认 10000 |

| 语言 id | 默认命令 | 找根的标记 |
| --- | --- | --- |
| `typescript` `javascript` `typescriptreact` `javascriptreact` | `typescript-language-server --stdio` | `tsconfig.json` `jsconfig.json` `package.json` |
| `go` | `gopls` | `go.mod` `go.work` |
| `rust` | `rust-analyzer` | `Cargo.toml` |
| `c` `cpp` | `clangd` | `compile_commands.json` `.clangd` `CMakeLists.txt` |
| `java` | `jdtls` | `pom.xml` `build.gradle` `build.gradle.kts` `settings.gradle` `settings.gradle.kts` |
| `kotlin` | `intellij-server --stdio`，没有就用 `kotlin-lsp --stdio` | `pom.xml` `build.gradle` `build.gradle.kts` `settings.gradle` `settings.gradle.kts` |
| `python` | `pyright-langserver --stdio`，没有就用 `pylsp` | `pyproject.toml` `setup.py` `requirements.txt` |
| `shell` | `bash-language-server start` | 无 |
| `markdown` | `markdown-oxide` | `.obsidian` |

```ts
// 写在 editor 那一项的 config 里，上面那个 tabs 写法照旧。
config: {
  lsp: {
    go: { command: ['gopls', '-remote=auto'] },
    python: false,
    // 工具链里的标准库源码不起服务；工作区里的 Rust 项目照常。
    rust: { exclude: ['**/lib/rustlib/src/rust'] },
  },
},
```

页头的圆点是当前文件的服务：运行中、正在启动、已退出、未启动，悬停看服务名、根目录和它最后写出的错误，点一下
重启。

服务自己退出会被重试三次（间隔 1s、3s、7s），稳定跑满 30 秒之后这三次会还回来；最后一个需要它的标签页关掉时，
服务一起关。

服务给编辑器的东西：诊断（画成下划线）、代码里名字上的悬停、搜索面板里的 `@` 符号，还有右键菜单里的跳转与引用：

| 动作 | 说明 |
| --- | --- |
| 转到定义、实现、类型定义 | 服务声明了哪项就列哪项；找到一处就跳过去，找到不止一处时列成一张表挑一处 |
| 查找引用 | 服务给出的每一处都列成一张表 |

右键菜单和结果表里的行用鼠标点，也可以用 vim 的 `j`、`k` 走、`Enter` 打开，`Esc` 关掉。

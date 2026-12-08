# @deepseek-ai/dsh-desktop-shell

[English](README.md) | 中文

桌面客户端:Electron 壳,主进程启动内嵌的 web 服务器——即 [apps/desktop-server](../desktop-server/README.zh.md) 经 pnpm deploy 物化的闭包,跑在随包捆绑的真实 Node 运行时上(绝不用 Electron 内建 Node,服务端因此保持在被测试的 engines 线上,`node:sqlite` 与原装 N-API 预编译产物照常工作)——传入 `--no-open` 使服务端不把地址交给系统浏览器,等到 `dsh web:` URL 行后在原生窗口里打开所服务的 UI。窗口是纯浏览器面:无 preload、无 Node 集成;外部链接交给系统浏览器。退出时拆除整棵服务器进程树(SIGTERM + 超时升级;Windows 走 `taskkill /T`)。

**工作区包名是 `@deepseek-ai/dsh-desktop-shell`,安装后的应用名却是 `@deepseek-ai/dsh-desktop`**:上游有自己的 `@deepseek-ai/dsh-desktop`、占着 `apps/desktop`,而 Electron 的 `userData`、`sessionData`、macOS 的 `logs` 目录以及更新器缓存目录都由应用名推出,改掉它会让每个已安装版本的 cookie、登录分区与 `desktop-state.json` 全部够不着。`electron-builder.yml` 的 `extraMetadata.name` 钉住打包的那一半,`src/app-identity.ts` 钉住源码树启动,`tests/artifact-names.spec.ts` 要求两者相等。

## 构建安装包

桌面发布有两个版本和一个排序编号。源码工作区与捆绑的 DSH 运行时保留上游版本，插件兼容性使用运行时版本。应用在实际 Electron `version` 旁嵌入 `dshRelease`：`schemaVersion: 2`、`runtimeVersion`、正安全整数 `buildSequence`、完整的 40 位小写 Git `revision`，以及 `kind`（`bridge` 或 `standard`）。只有 `buildSequence` 用于更新排序；revision 标识源码，只判断相等。普通构建的应用版本与运行时版本必须相等。

本次迁移示例使用过渡应用版本 `0.2.2-rc.4`、运行时 `0.2.2-rc.1`，然后发布序号更大的普通 `0.2.2-rc.1` 构建。这些是示例发布值，不是已发布版本或固定协议常量；示例构建号也尚未分配为正式发布。选定过渡版本前，须清点所有历史发布，确认它高于全部旧应用版本，不能只看当前 `latest`。打包在签名前通过 `extraMetadata.version` 设置应用版本，并保留 `extraMetadata.name`；源码包版本与版本同步检查保持不变。每个序号在两个平台间统一分配且只分配一次：任何包内字节变化，包括同一源码重新签名或压缩，都需要新序号。见[桌面构建升级指南](../../docs/upgrade-guide/v0.2.2-rc.1/desktop-build-updates/guide.zh.md)。

```sh
pnpm exec tsx apps/desktop-shell/scripts/package.ts --help
pnpm exec tsx apps/desktop-shell/scripts/package.ts --mac --win --build-input build-input.json
```

Mac 最终产物验证需要 macOS 的 `ditto`、`hdiutil`、`plutil` 和 `codesign`。NSIS 验证需要完整的 7-Zip 可执行文件，由 `DSH_RELEASE_7ZIP` 选择，或默认使用 macOS/Linux 的 `7zz`、Windows 的 `7z.exe`；捆绑的 `7za` 不支持 NSIS。解包器缺失或身份验证失败时，不会写入最终发布清单。

产物落在 `apps/desktop-shell/dist-app/`。流水线按 python/sdk-runtime 配方暂存服务端(legacy hoisted `pnpm deploy`,经 `pnpm dlx` 用暂存 rc.38 的那个版本 pnpm 11.7.0 运行、恢复 hoist、重装 deploy 删掉的工作区开发依赖、物化符号链接、像发布时那样把暂存的 `@deepseek-ai/dsh` 清单里的 `workspace:` 范围改写成暂存树里的版本,使插件管理器从注册表提供官方按需组合包),删掉本机编译的原生 `build/` 树以强制走多平台预编译产物,补齐 macOS 安装时跳过的平台分包可选依赖的 Windows x64 成员(名字里写 `win32-x64`,或像 sherpa-onnx 那样写 `win-x64`;以版本范围声明的成员,取本机已装成员的版本;`.cache/npm-pack` 里已有的压缩包,哈希与 registry 上该版本的 `dist.integrity` 一致时直接解压,每个压缩包用一次 `npm view` 核对,其余的用 `npm pack` 重新取),再按平台暂存 Node 运行时(`--skip-repo-build` / `--skip-deploy` 复用既有产物)。仓库构建是带 `DSH_CLIENT_TITLE=北冥` 的 `pnpm run build`，该值是所有界面语言下的浏览器标题（`scripts/client-build.ts`）；客户端构建记录或 `apps/web/dist/index.html` 缺少这个标题时，运行在暂存之前停下，`--skip-repo-build` 也一样。通过这项检查后再打包 `@deepseek-ai/dsh-desktop-app`；它的浏览器半边不嵌入任何客户端构建取值。每份载荷冒烟测试之前先过一道载荷门禁:每条平台规则至少丢弃一个目录,每个平台分包目录都要对得上它所在的 target,活下来的模块不得按名解析已被裁掉的包。打包载荷(`scripts/bundle-closure.ts`)要查找的第三方包名里含 `'`、`"` 或 `` ` `` 时,它在构建或删除任何东西之前就停下,因为它的可达性扫描读说明符只读到下一个引号字符为止。每次运行(`--skip-deploy` 也一样)还会在暂存的 LibreOffice kit 为 `darwin-arm64` 或 `win32-x64` 声明的引擎版本不是这个包要带的那个——`DESKTOP_ENGINE_HOSTS`(`scripts/office-engine-gate.ts`)里的 `engineVersion`,两个目标都是 0.1.5——或是 `ENGINE_DOWNLOADS` 没登记的版本时停下(见「Office 引擎服务」一节)。部署按发布时长而不是按锁文件解析 kit,所以新版 kit 发布满一天之后重新部署,暂存到的就是它。要带上它,得先登记它的引擎(已发布压缩包的大小、`dist.integrity`,以及在这个版本上验过的一次转换),再调高 `engineVersion`;之后每个下载过引擎的人都会在不被询问的情况下把新版本下载一次。用 `--skip-deploy` 复用一份能通过这项检查的暂存可以保住当前版本,但那份暂存也带着它那次部署暂存下的工作区包、客户端 bundle 与 vendored 插件,所以只适合在这个壳之外什么都不改的重新打包;新版 kit 发布满一天之后的其他发版,要么登记它的引擎并调高 `engineVersion`,要么在 `pnpm-workspace.yaml` 的 `overrides` 里钉住 kit,而那属于 core patch。不带 `--skip-deploy` 的运行在部署之前先删掉 `staging/server`,所以被这项检查停下的运行留下的是被拒的 kit;能通过检查的暂存要在这样的运行之前另外复制一份,复用前再拷回 `staging/server`,`--skip-deploy` 才会用到它。

**构建输入与发布清单是不同文件。**`--build-input` 读取 `{version, dshRelease, platforms}`，不要求最终摘要。`platforms` 为 `["darwin"]`、`["win32"]` 或两者，必须与 `--mac` / `--win` 相符。打包命令中的 `--release-manifest` 是 `--build-input` 的别名，两者不能同时传入。输入 revision 必须等于干净检出的 HEAD；源码 shell 与 app-boot 版本必须等于 `runtimeVersion`。`--skip-repo-build` 必须同时传 `--skip-deploy`；两者复用的暂存必须匹配已记录的源码身份、内容摘要与实际运行时版本。跳过编译不能从未经验证的旧输出创建新部署。

检查新生成且非空的产物及解包后的应用身份后，打包对最终字节计算摘要，写入 `dist-app/release-manifest-b<sequence>-<targets>.json`；两个平台都构建时，targets 固定为 `darwin-win32`。`--output-manifest <file>` 可选择其他输出；已有清单绝不覆盖。清单包含 `{version, dshRelease, platforms}`，各平台项记录 `arch` 和 `artifacts: [{fileName, sha512, size}]`。普通产物名含构建序号；过渡包命名保持旧客户端兼容。清单包含 macOS zip/dmg、Windows NSIS 及各自 blockmap，具体由 [artifact-names.ts](scripts/artifact-names.ts) 定义。发布者必须在发布前验证生成的原生包；解析与身份检查本身不能证明可安装。

**整个构建跑在自己创建、结束即删的一次性 `$DSH_HOME` 上**,于是它启动的任何服务端都不会改动这台机器自己的 harness 状态——`prepareProfile` 会重写 profile 的根配置,`healProfilesModuleFallback` 会把每一条扁平兜底符号链接重指到这次构建随后就要删掉的暂存树上。启动门禁按壳播种真实 home 的同样方式播种那个临时 home,再要求每个声明了浏览器那一半的内置插件都出现在所服务 index 点名的 client 模块里,于是它证明的是载荷的性质,而不是构建机自己 profile 的性质。

**启动门禁像已安装的壳那样运行暂存的服务端,暂存树必须带齐安装包的整个依赖闭包。**暂存启动与 `--dump-config` 运行时去掉 `NODE_PATH`、`npm_*` 与 `PNPM_*`:pnpm 的 `.bin` shim 会导出指向工作区 `node_modules/.pnpm/node_modules` 的 `NODE_PATH`,继承它的服务端会从构建检出里找到载荷缺的任何东西。暂存树缺少 `@deepseek-ai/dsh` 的任一生产依赖或必需 peer(沿每个包自己的依赖追下去,扣掉有意扣下的包)时,`verifyStaging` 失败;每份成品载荷只按这个闭包里 `@deepseek-ai` 的部分核对,因为 `scripts/bundle-closure.ts` 会把第三方包内联掉。pnpm 的 legacy 部署器把 `@deepseek-ai/dsh` 放在部署源旁边,它的一部分生产依赖(包括 `@deepseek-ai/dsh-base`)只在它内部的 `node_modules` 里;`restoreLegacyHoists` 通过 `scripts/legacy-hoists.ts` 把它们拷进暂存树。部署不安装 peer,所以闭包只以 peer 形式点名的 Service Definition 包,由 `apps/desktop-server/package.json` 直接列出。暂存树里的 `@deepseek-ai/cordis` 不恰好是一份时,`verifyStaging` 同样失败;份数按每个目录自己 `package.json` 的 name 在任意深度计数,嵌套的 `node_modules` 与 `.pnpm` 存储条目都算:每个内置插件都把它列为 peer,第二份(比如某个插件自己安装时解析到的 registry 版本)会让加载它的插件拿到宿主的 cordis 不共享的类与模块状态(`scripts/staged-boot-gate.ts` 的 `SINGLE_COPY_PACKAGES`)。`withholdPackages` 删掉扣下的包后写入占位包;`verifyStaging`(`--skip-deploy` 也一样)要求每个占位包都在 `node_modules/<包名>`、目录里只有逐字节一致的 `package.json`,否则失败;扣包目录检查只放过恰好这些目录,别处的副本或多出文件的目录照样报出。暂存启动经浏览器用的 RPC 路由问启动起来的服务端的插件管理器:组合包列表必须非空且不含任何扣下的包,按名字启用每个占位组合包必须以 `not-bundle` 被拒且不改任何文件;启动输出与 `--dump-config` 的 stderr 都不得出现 `patch: entry "auto-review" not found`。

## 关掉窗口,以及被叫回来

**Windows 上关闭按钮会问一次它该是什么意思**:「最小化到托盘」还是「退出应用」,配一个「记住我的选择」。不勾,答案只管这一次;勾上,答案作为 `closeAction` 写进 `desktop-state.json`,此后每次关闭都照办、不再问,直到托盘菜单的「关闭时询问」把它清掉。最小化按钮原样不动——它仍然是普通的任务栏最小化。托盘图标从启动起就在,于是「最小化到托盘」指的是屏幕上已有的东西,窗口隐藏期间 **检查更新** / **退出** 也仍然够得着;菜单是 打开 / 检查更新 / 关闭时询问 / 退出,和菜单栏一样本地化。每一次退出——托盘的、记住的、更新触发的——都走同一条停服务器的 `before-quit` 拆除链;更新对话框会先把窗口显示出来再挂上去,因为挂在隐藏窗口上的窗口模态对话框既看不见也找不到。macOS 保留自己的习惯:关窗把应用留在 Dock 里,`activate` 重开窗口,所以没有菜单栏图标。

**客户端会说哪个会话在等你。**够格的时刻有三个——会话跑完了,会话在等批准或等回答,以及会话收到了一条到点的提醒——窗口有焦点时三者都不打扰。三者都从壳自己启动的那个服务器上读,走 `/api/remote.mux`,也就是浏览器 UI 在消费的那条 WebSocket,在它上面开一条 `$events` 逻辑流;为此上游没有新增任何东西,而这条流在重开时会重放仍然挂着的请求,所以每个请求只报一次。提醒是靠定时服务每次提交改动后发出的 `schedule/changed` 事件察觉的:壳随即读一次 `schedule/catalog`,凡是基线里没有的已送达消息 id(`lastDelivery.messageId`)就报,每条消息只报一次。同一批到点的周期提醒共用一条消息,服务器却逐条提交,所以这一批只弹一条通知,列出的是报出这条通知的那次读取里已有的提醒;在那次读取之后才提交的同批提醒,既不列名,也不再另报。每当这条流变为就绪,壳都重读一遍基线,只保留这次读取报出的、在壳收到就绪帧之前已送达的消息:壳开始监听之前或流断开期间送达的提醒一概不报;在就绪帧之时及之后送达的照样报,包括在这次读取途中送达的;就绪帧到达前那几毫秒里送达的,只有这次读取还没报出它时才报。读取失败时往 `dsh-server.log` 写一行、什么也不报;基线保持原样,于是下一个 `schedule/changed` 到来时,那次成功的读取会补报失败那次漏掉的提醒,除非那条任务在这期间又送达了一次。窗口有没有人在看,是在这条补报的通知发出时才判断的,所以用户在窗口有焦点时亲眼看着送达的提醒,读取失败后仍可能再弹一条通知。提醒的消息标题是「提醒」,正文是「<会话标题>」：<提醒名称>,每条提醒存储时都带有名称。被这条提醒唤醒的那次运行结束时不再报「任务已完成」:指的是该会话这样一次运行:随之读到这条提醒的那个 `schedule/changed` 到来时它仍在进行,且开始时间既不早于提醒到点时刻和送达前五秒、也不晚于送达后五秒,所以用户在这段时间之外开始的运行,结束时照常报。每条消息用发出那一刻 `session/list` 报的标题称呼它的会话;会话还没有标题、或者查询失败时,称作「会话」,查询失败还会往 `dsh-server.log` 写一行,带上查询失败的原因。Windows 弹系统 toast,点击把窗口抬起来,而审批的 toast 上带两个按钮:「拒绝」直接在 toast 上答复这次请求——走的是页面上那张审批卡同一条 `$events/result` 答复,所以卡片会随之消失——「去看看」把窗口抬起来;没有「批准」,因为 toast 只报了工具名、别的什么都没有,而批准得当着它批的那东西给。**壳弹出的每一条 toast,一旦被人动过、或者它所问的那件事已经结束,就会被撤下**,否则 Windows 会把它连同它带的按钮一直留在操作中心里可按:按钮被按下了、壳自己那份一分钟宽限的答复发出了、请求被取消了,或者壳已经不再盯着那个服务器。此后再按按钮——横幅几秒钟就收进操作中心,所以超过那一分钟才按下才是常态——抬起来的是窗口而不是一次答复,用户在那里才看得见卡片还在不在、还能不能答。而应用重启后仍留在操作中心里的 toast,它的按钮够不到任何投递:壳没有注册 Electron 的冷启动激活回调,刚起来的壳也没有可以把这一按对上的投递。macOS 显示 Dock 角标并弹跳一次,不往通知中心投任何东西——十来个跑完的 turn 会变成十来条要一一划掉的横幅,而角标只说有几条,并在窗口获得焦点时清零。角标数的是跑完的会话和送达的提醒,加上仍在等待的请求,每个算一个:请求被取消——有人在窗口里或别的客户端上答了——或者壳不再盯着那个服务器时,它就从计数里减掉,计数不会低于零。壳自己那份宽限答复不会把请求从计数里减掉,因为页面还挂着这个请求,而服务器不会给已经答过的客户端发取消;让窗口获得焦点就会清零。

**通知打开的是应用,不是会话。**Web UI 没有 URL 路由,壳无处可导航;是侧边栏自己的待交互与已完成标记指认出那个发问的会话。

**macOS 上把窗口点到前台的那一下也会生效。**应用窗口设了 `acceptFirstMouse`,于是窗口不是活动窗口时点在某个控件上,既把窗口激活,也让这一下落到那个控件上,而不是只激活窗口、把控件留给第二下。Windows 上第一下本来就会落到控件上,Electron 也只在 macOS 上提供这个选项。壳开的其他窗口保持默认。

**共享的桌面外观与账号入口已启用。**主窗口在 macOS 上使用 `hiddenInset` 和侧边栏材质，在 Windows 上使用隐藏标题栏与跟随主题的控件覆盖层。共享账号插件提供「更多 → 设置／意见反馈／DeepSeek 登录」。`src/account-login.ts` 读取 `account/watch` 中类型为 `snapshot` 或 `credentials-changed` 的更新，将 `state.attempt` 中等待浏览器授权且通过安全校验的授权 URL 在系统浏览器里打开一次，重连后也不重复打开；PKCE 与令牌留在 Host。格式错误的更新会关闭流并记录不含授权 URL 的诊断，然后重连。壳不提供 `dshOnboarding`，因此不会挂载官方那会改写偏好的首次引导。自定义快捷键通过这套桥接与原生按键拦截使用 `desktop` 运行时。

**所服务 UI 的下载只问一次,完事把文件指给你看。**窗口是浏览器面,却没有浏览器的下载管理器,于是 Electron 对一次下载的回答是一张什么都不解释的「存储为」面板——而发起下载的页面早已宣布下载开始了,会话日志导出在传输一开始就打出「Session 导出已开始下载」。因此,重定向链上每一跳都与内嵌服务器同源的传输,改用壳自己的保存对话框:「保存文件」,旁边写着「保存 `<文件名>`」,一个「保存」按钮,默认落在系统下载文件夹里、用下载自己建议的文件名——该名字已被占用时,在最后一个点后缀之前插入 ` (2)`、` (3)` ……——而文件从这里可以存到任何地方。**这个对话框不声明任何文件类型过滤。**凡是服务器以附件形式发出的东西都会走到这里——会话日志导出、侧栏的工作区文件下载,以及往后插件添的任何东西——而过滤器会把它没料到的那些改名,因为 macOS 把 `filters` 映射成 `setAllowedFileTypes:`,而 Electron 不设 `allowsOtherFileTypes`。传输完成后,文件会在系统文件管理器里被选中:壳把文件指给你看,而不是播报一句,因为在一台从未授权应用发通知的机器上,通知是静默的。划掉对话框就取消这次下载,不再多说;写盘失败则弹出一个点名该文件的错误框。这三种结局各在 `dsh-server.log` 里留一行。同源包含页面为自己铸造的 `blob:` URL,它的 origin 就是页面自己的;`data:` URL 不带 origin,永远不会被接管,来自其他 origin 的传输也一样,从别处起手再重定向进服务器、或从服务器起手再重定向出去的也一样——它们保持 Electron 的默认行为,连那张面板一起,因为不是这个壳服务出去的文件就不归它安置。macOS 把下载文件夹拦在 TCC 后面,所以 `electron-builder.yml` 里的 `NSDownloadsFolderUsageDescription` 给系统的授权弹窗一个说得出口的理由:对话框还开着的时候,Chromium 就已经把到达的字节写进默认下载目录了,不管用户最后把它送去哪里。

## 更新机制

过渡客户端与普通客户端通过 electron-updater 的 `generic` provider 读取 v2 静态更新源。原目录继续供旧客户端使用：

```
https://lhr.ink/dsh-updates/v2/win/  latest.yml + build-named NSIS installer
https://lhr.ink/dsh-updates/v2/mac/  latest-mac.yml + build-named zipped app
https://lhr.ink/dsh-updates/win/     legacy latest.yml pinned to the bridge
https://lhr.ink/dsh-updates/mac/     legacy latest-mac.yml pinned to the bridge
```

清单保留 electron-updater 的标准 `version`、`files`、`path`、`sha512`、`size` 字段，并携带与应用相同的 `dshRelease` 身份。builder 配置与运行时都显式指定 `channel: latest`。v2 只接受构建序号更大、运行时版本不倒退且 `kind: standard` 的目标；相同序号对应不同身份会使检查失败。这允许过渡 rc.4 → 普通 rc.1，以及 rc.1 → 另一个 rc.1 构建，无需虚构 Electron 版本或开启 `allowDowngrade`。已安装身份缺失或损坏会禁用自动更新；更新源身份损坏属于检查失败，绝不会显示「已是最新版本」。

v2 的每个 `files[]` 条目必须原样命名所发布的文件；百分号编码、绝对 URL、路径、查询串和片段会使整份清单无效。macOS 先按库的 arm64 规则筛选全部条目，再要求恰好一个 `.zip`。Windows 要求恰好一个 `.exe`，且其名称不能指向另一架构。零个或多个候选都会使检查失败，确保冻结产物就是库将下载的文件。

**下载过程是安静的,只有装得上的更新才不是。**静默检查——启动后 15 秒、此后每四小时、**帮助 → 检查更新**,以及设置里的那个入口——发现新版本就直接开始传,不先征询。整个传输过程不上屏:没有对话框、没有窗口、没有任务栏或 Dock 进度,也不请求注意。唯一可见的状态是它的终点——一个已下载并校验通过的更新——由壳经下面那个更新服务报出,再由设置窗口画出来。**没有用户的决定就不会发生安装**,退出时或别的任何时候都一样:`autoInstallOnAppQuit` 关闭，设置按钮通过下文所述的壳原生确认请求安装。没装的更新留在盘上，下次启动照样报出来。帮助 → 检查更新 位置与文案都不变,跑的是同一个静默检查,作答只有「已是最新版本」「无法检查更新」两种——别处不显示的就这两个状态。「无法检查更新」的详情先是失败信息的第一行,再是一行 `错误码:`,列出 `cause` 链上的全部错误码(`ENOTFOUND`、`HTTP_ERROR_503`、`DSH_TRANSFER_CUT ← UND_ERR_SOCKET`),或被放弃的请求的 `TimeoutError`/`AbortError`;两样都没有的失败不显示错误码这一行。查到新版本的检查什么都不说:更新已经在设置那一行上,装它的按钮也在那里。在下载页那一层,手动检查查到新版本时改问「发现新版本 / 去下载」,因为那一层没有别的口子把下载交出去。

**原生对话框用于安装确认、强制更新，以及未签名 macOS 的下载交接。**在 Windows 上它们全部挂在应用自己的窗口上,因为没有 parent 的对话框可以被系统排到用户正在用的东西后面,更新提示就这样存在却没人看见;在 macOS 上它们刻意不挂 parent,因为那里带 parent 的对话框是 sheet,任何抬起父窗口的动作——比如点一下 Dock 图标——都会像按下它第一个按钮那样把它结束掉。两边都一样:应用不在前台时会先请求注意,Windows 闪任务栏按钮,macOS 弹一次 Dock 图标。

**安装既不静默,也不需要走向导。**可选的形态有三种,只有中间那种既诚实又无需点击:

| | 用户看到什么 | 为什么不选 |
|---|---|---|
| 完整向导 | 目录页、进度页、完成页 | 重问一遍原生确认已经回答过的问题;读起来像重装 |
| 静默(`/S`) | 什么都没有——直到出错 | 没有任何界面的安装无法自报进展,而 NSIS 的卸旧失败框照样会弹(`handleUninstallResult` 的 MessageBox 不带 `/SD`),于是唯一到达用户面前的东西是一个来路不明的报错 |
| **只留进度条** | 一个进度窗,不提问,应用自己回来 | — |

Windows 以 `--updated --force-run` 启动安装器，只显示进度。拿掉向导靠的不是静默:目录页在 `--updated` 时由模板自己的 `skipPageIfUpdated` 跳过,完成页由 `build/installer.nsh` 以同样方式跳过,MUI 自己的 `SetAutoClose true` 在安装段结束时关窗。重新拉起应用于是成了我们的活——模板的拉起条件是 `${if} ${isForceRun} ${andIf} ${Silent}`,非静默安装永远满足不了——所以 `customFinishPage` 用 `ExecShellAsUser` 启动它,顺带丢掉安装器的提权令牌。`$INSTDIR` 在 `.onInit` 里读自 `HKLM\SOFTWARE\<APP_GUID>\InstallLocation`——也就是安装段写下的那个值——该值缺席时退回 `%ProgramFiles%\DSH Desktop`;所以只要当初那次安装留下的这个键还在,更新就落在应用已占的目录。

**Windows 为所有用户安装，因此安装器会提权。**`perMachine: true` 要求旧版本的 per-machine 卸载具有管理员权限。`src/windows-install.ts` 不提权启动绝对系统路径下的 PowerShell；其中的 .NET `Process.Start` 请求用 `runas` 为暂存安装器自身提权，并在壳获准退出前报告原生启动结果。普通 UAC 设置会显示系统授权提示；「从不通知」可能直接授予权限。`packElevateHelper: true` 继续为旧版更新客户端打包 `elevate.exe`，但当前交接不通过它启动。缺少提权可能让卸载以 `Failed to uninstall old application files: 2` 中止。

**另一条路是旧卸载器的暂存路径,把它压短的是 `build/installer.nsh`。**更新会带 `--updated` 运行**旧**卸载器,它的卸载段在删除任何东西之前,先把安装目录里的每个文件搬进 `$PLUGINSDIR\old-install`。`$PLUGINSDIR` 位于 `%TEMP%`,所以每个暂存路径都是这个前缀加上该文件相对安装目录的路径——对装到 `D:\soft\DSH Desktop` 的安装,这个前缀长了 34 个字符,而载荷里最深的文件本就在 208 个字符处。261 个字符比 MAX_PATH 多一个,NSIS 又不支持长路径,搬移以 `ERROR_PATH_NOT_FOUND` 失败——模板把它报成 `File is busy`,而事实并非如此。五次重试之后安装器弹出「DSH Desktop 无法关闭」,而「重试」执行的又是同一次注定失败的尝试,因为超长的那条路径每次都是同一条。`customRemoveFiles` 替换掉了这套暂存:安装目录被**整个**改名成它自己的同级兄弟目录再在那里删除,于是它下面每条路径都保持原有长度,而且整个搬移留在同一个卷上。`customInit` 仍然先清掉旧版本的进程——应用本身、它的 `node.exe` 服务端,以及旧版更新客户端从应用自己的 `resources` 目录启动的遗留 `elevate.exe`——因为活着的进程会让那次删除留下一个暂存目录,并让随后的解压覆盖旧版本仍在读取的文件。它先立刻杀掉 `elevate.exe`（不带 `/T`，否则也会杀掉经这个遗留 helper 启动的安装器）,再给应用与服务端 10 秒自行退出,超时后对残留连子进程一起杀。围绕它,普通退出时对停服务器封了顶（Windows 4 秒，落在安装器自己的耐心之内；别处 10 秒），到点照退；安装则必须确认已停止;每次启动还会杀掉上一轮留下的服务器,匹配的是本安装那个内置 Node 的完整路径,而不是 `node` 映像名。

**那个「它还在跑吗」的判断,可能把满机器的进程都当成应用。**模板自带的「它还在跑吗」这一步收一个文件名参数,然后在 PowerShell 分支里把它忽略掉:它数的是可执行文件路径以 `$INSTDIR` 打头的进程,只要个数大于零就回答「在跑」。这个前缀不补分隔符,而 `String.StartsWith("")` 对任何字符串都为真——于是一个没解析出来的 `$INSTDIR` 会匹配整台机器,连安装器自己都算在内。它的清理这一步照同一个集合逐个 `Stop-Process -Force`,大多数会失败,下一轮又发现残留,最后停在「DSH Desktop 无法关闭。请手动关闭它,然后单击重试以继续」,而「重试」回到的是同一个循环。但上面那个对话框并不是这样来的——报告该问题的机器在一次失败安装中被以 250ms 采样盯了全程,看到的是五次 `old-uninstaller.exe`,以及一次进程检查都没有;它的 `$INSTDIR` 从向导里直接读出来是 `D:\soft\DSH Desktop`。这个过度匹配本身仍然是真的,而且拒绝它的代价很低。

`build/installer.nsh`（按文件名从 `buildResources` 被取用）让 `customInit` 在任何进程清扫前，等待 `--dsh-update-owner-pid` 指定的精确进程退出，最多 30 秒；超时会中止，不替换文件。未传该选项的旧客户端保留原有清扫行为。其中的 `customCheckAppRunning` 把模板的进程检查整个换掉——安装器在卸旧之前走它,卸载器在开始搬文件之前也走它,两边经过的是同一个宏。它先清 `elevate.exe`,单独清、不带 `/T`（在旧版交接中，安装器是它的子进程，树杀会把安装本身杀掉；先清它也把该安装器从应用的子孙链里摘了出来）,再给应用与服务端 10 秒自行退出,超时后对残留连子进程一起杀——服务端自己的子进程占着同一批文件。三条硬约束框住它:`$INSTDIR` 只有在是绝对路径、长过卷根、目录存在、且目录里有本产品的可执行文件时才用作前缀,用时必补分隔符;本进程的 pid 从每个匹配集里排除;全程不弹任何对话框,因为一个用户满足不了的框正是内置版本走死的地方。前缀不可信时,清扫改按精确映像名——`elevate.exe` 经由本进程自己的祖先链定位,应用连树一起杀——而绝不碰裸的 `node.exe`,那名字在任何机器上都属于别人。围绕这一切,普通退出时对停服务器封了顶（Windows 4 秒，落在安装器自己的耐心之内；别处 10 秒），到点照退；安装则必须确认已停止;每次启动还会杀掉上一轮留下的服务器,匹配的是本安装那个内置 Node 的完整路径,而不是 `node` 映像名。

**启动页确认收据里的目标。**启动会把运行构建记进 `desktop-state.json`，但版本或序号变化本身不代表更新成功。「已更新到 vX.Y.Z」提示要求运行身份与安装收据的完整目标匹配，且不是该构建的重复启动。这确认的是应用身份，不保证服务端启动成功或数据库健康。

**确认安装失败后**，下载好的安装程序仍在 `%LOCALAPPDATA%\@deepseek-aidsh-desktop-updater\pending\` 里。手动运行它——右键**以管理员身份运行**——装的就是这次更新要装的那一版，会话记录两种路径下都在。per-machine 卸旧需要管理员权限。启动结果未知时，必须先按下文说明检查已有安装器。

**pending 缓存清理要求精确的安装目标。**交给安装器前，壳先把完整的 `from`、`target` 身份，以及暂存文件名和 SHA-512 持久化到 `installedUpdateV2`；收据写入失败就停止交接。之后启动时，仅在运行身份等于该目标，且 `update-info.json` 仍指向所记录文件及摘要时清空 `pending`。运行旧构建、无关的更高构建，或遇到不同的 pending 下载，都会保留缓存。删除失败保留收据以便重试，缓存根目录的基线（`update.zip`、`installer.exe`、`package.7z`、`current.blockmap`）保持不动。旧收据没有目标身份，不授权清理。新 reader 保留旧偏好；旧 writer 可能丢弃新字段，这只会安全地留下缓存，不会被当成安装成功。

**如果连这条路也停在「无法关闭」**,说明本产品记录的安装目录丢了,把它写回去就足以放行一个旧版安装器:

```
reg add "HKLM\SOFTWARE\e36966b0-1805-5ec4-9648-404e09da7db1" /v InstallLocation /t REG_SZ /d "D:\soft\DSH Desktop" /f /reg:64
```

键名是 electron-builder 由 `appId` 推出的 GUID,也是安装器读取目录的唯一出处——旁边那个 `Uninstall` 项只带 `DisplayName` 与 `UninstallString`,本来就没有 `InstallLocation`,在那儿看到空值并不说明任何问题。这个值缺失的代价不止那句提示:`uninstallOldVersion` 会把从 `UninstallString` 推出的正确目录当作 `_?=` 交给旧卸载器,而旧卸载器自己的 `initMultiUser` 又在卸载段开始前用同一个空键覆盖掉 `$INSTDIR`——于是它什么也没卸,新版本却装进 `%ProgramFiles%\DSH Desktop` 这个兜底目录,应用被悄悄搬了家,旧的那份留在原地。

**macOS 原地安装要求签名连续。**Squirrel.Mac 要求替换件满足当前运行应用的 designated requirement；新包自身验签通过并不足够。ready 只表示下载文件及交接已准备好，原生签名校验仍可能在安装时失败。用户接受原生确认后，壳显示「正在安装 vX」并隐藏主窗口；ShipIt 必须等应用进程退出才能换包。收到原生安装失败报告后，会恢复服务并采用下文所述的下载页后备路径。

<a id="installation"></a>

**每次安装都必须先经原生确认，才会停止工作。**警告明确说明安装会停止所有对话、后台作业和终端，包括排队的工作与关闭前新开始的工作，未完成的进度可能丢失。普通安装默认选中取消；强制更新的启动安装提示给出相同警告，并默认选中退出。设置里的点击或通过鉴权的 API 请求都不能代替这次同意。

**安装前必须确认服务端已停止。**同一时刻只有一次安装尝试负责确认、收据、停服、安装器交接和失败恢复。并发点击或 API 请求被忽略并记入日志，不会重写或清空该次尝试的收据。Windows 会在 teardown 前重新读取已接受的同一暂存文件；名称、大小与 SHA-512 仍须匹配冻结候选。校验失败、收据写入失败或 teardown 未确认时不会调用安装器。检查不能替换候选。

teardown 失败或 Windows 明确拒绝启动安装器（包括取消 UAC，`1223`）会清除本次收据并进入恢复流程。只有相关进程确认 gone 后，壳才重新创建 Office 服务、替换其启动环境并重启服务端。恢复完成后，已验证候选才回到 ready，并释放安装所有权；已停止的任务不会自动续跑。进程状态仍不确定时，恢复停止，错误被记录并显示，用户需要重启应用；不会启动可能与旧服务端并发写入的新实例。强制更新的启动拦截仍保持 UI 关闭，并提供重试或退出。

Windows 启动报告缺失或无效时，结果未知，不属于明确拒绝。壳会保留收据和安装所有权，不恢复服务端、不自动重试，也不宣称成功，而是提示用户检查系统授权或安装器窗口。之后的启动只有匹配收据中的目标身份，才能确认成功。

没有签名证书的构建用系统浏览器打开下载，只在启动时或手动检查时，绝不在会话中途。它与原地更新路径使用相同的、经过验证的构建序号和运行时版本规则。壳每次启动用 `codesign` 探测一次当前应用，要求签名包含证书颁发者并排除 ad-hoc 签名；探测失败也选择下载页。`DSH_MAC_SIGN=0` 会为本地包加上 ad-hoc 签名，让资源通过严格的安装包完整性校验，同时不使用发布证书；单有资源签名文件不能启用原地更新。证书签名构建的原地更新若发生与发布身份无关的致命错误，本次运行剩余时间可以改用同一下载页，并把原因写入日志。身份错误仍显示为检查失败。

**下载中断会先重试,然后续传。**electron-updater 不保留失败传输的任何部分:全量下载不发 `Range` 头,而任何错误都会删掉半截文件并清空 pending 目录。因此 `src/download-retry.ts` 在失败前面放了三次完整重试——间隔 2 秒、6 秒、18 秒——而这一切都不上屏。会重试的是网络:连接被切断或被拒绝、DNS 失败、请求超时、任何 `net::ERR_…`,以及更新源返回的 5xx、408、425、429。不重试的是判定:`ERR_UPDATER_*` 拒绝、签名不符、校验和不匹配、4xx——以及分类器不认识的任何失败,它们默认按致命处理,这样一个不认识的错误不会再赔上三次整包传输。判定所依据的 code 会顺着失败的整条 `cause` 链去读,因为遇上它的是 Node 的 `fetch` 时,**连接被对端重置**只在那条链上留下名字——交到调用方手里的是一个光秃秃的 `TypeError: terminated`;决定权归最外层那个 code,所以一个裹着网络失败的拒绝仍然是拒绝。有两种失败在这两处都不留名字,各自有一条规则接住:被 `AbortSignal.timeout()` 或一次 abort 放弃掉的请求,判定读它的 `name`——`TimeoutError`、`AbortError`——于是更新源一次慢应答花掉的是一次重试,而不是 macOS 在本次运行剩余时间里的原地安装那一层;而被回绝时拿到的状态码,会以 `HTTP_ERROR_<status>` 挂到那个失败上——它的消息是本仓库自己写的中文,这里没有任何模式认得:壳自己那半传输这样挂,于是那里的 503 会重试、404 不会;壳自己那次清单读取也这样挂,否则一个被回绝的清单什么名字都没有。致命失败遵循上述更新层级规则。

**续传固定在已检查的候选上。**只有当 `src/differential-cache.ts` 已证明下一段所说的那对文件时，传输才是差分；否则是全量下载。先运行更新器的普通传输；有界重试用尽后，`src/resumable-download.ts` 用 `Range` 和 `If-Range` 续传冻结候选的 URL、大小和 SHA-512，传输期间不会重新获取 `latest` 来选择其他构建。重试间隔为 2 秒、10 秒、30 秒、2 分钟和 5 分钟；断连、60 秒空闲超时或正文不足可以重试，错误的 `206`、重复 `416` 或最终摘要不符则失败。半成品留在 `pending` 之外，避开更新器失败时的删除；含构建号的文件名与预期摘要区分不同下载。

**差分传输需要一对已验证的文件。**`src/differential-cache.ts` 在 `<updaterCacheDir>/dsh-differential/` 下保存当前已安装构建的一整个产物，旁边一份记录写明完整发布身份、平台、架构、大小与 SHA-512。每次传输前，壳会重新读取该产物：身份不是当前运行的构建、或字节已不再匹配时拒绝这一对；随后为产物配上以它自己的文件名发布的 blockmap。只有被证明的一对才会以 `AppUpdater.differentialDownloadBase` 交给库，`patches/electron-updater@6.8.9.patch` 读取其中两个本地路径，取代缓存目录里的 `current.blockmap` 和按版本替换得到的旧 URL。其余情况一律全量下载：产物缺失或被替换、以其他方式安装的构建、取不到的 blockmap，以及未保存这份缓存的构建之后的第一次更新。当前运行构建的基线会在更新仅处于已下载状态时保持不动，而安装完成后的首次启动会在清空 pending 前导入暂存的产物——若导入遇到瞬时文件锁，则保留 `pending` 与安装收据供下次启动继续完成——从而使升级后的下一次传输走差量更新；代价是多占一整个产物的磁盘。缓存建立之前就已安装的构建，下一次更新仍是全量。

只有冻结产物会连同 `update-info.json` 暂存，再交回 `downloadUpdate()`，由库验证缓存并发出 `update-downloaded`。标为 ready 前，事件必须匹配冻结身份，还要读回其 `downloadedFile`：basename、字节长度和 SHA-512 都必须匹配冻结产物。校验期间禁止安装和替换候选；不匹配或读取失败会报告 failed，并保留候选。检查不能替换正在下载或已经 ready 的候选，包括其说明。

强制更新阻断启动时，身份、文件名、大小或 SHA-512 不符，以及读取或摘要异常，都会显示与传输失败相同的「更新下载失败」重试/退出对话框。重试会重新完整下载同一冻结候选，不会自动安装，也不会打开主界面；退出则结束应用。非强制更新失败仍在设置中显示 failed 并提供重试。强制启动路径不走续传兜底。传输重试与最终结果写入 `dsh-server.log`。

缓存命中会绕过 electron-updater 的下载 task，包括其中的 NSIS 签名检查。Windows 可执行文件当前没有 Authenticode 签名（`signExecutable: false` 且无 `publisherName`）；启用签名时也必须在缓存路径验签。macOS ready 状态不能代替安装时 Squirrel 的原生 designated requirement 校验。更新器日志保留原生准备完成与缓存目录的诊断，不输出差分分块计划。

**要求多于一个范围的差分下载已打补丁。**electron-updater 6.8.9 没有给多段响应挂 `error` 监听,而计划中范围多于一个时发出的正是多段请求,于是传输中途被切断的连接会抛出一个没人监听的 `error` 事件——主进程里的未捕获异常,也就是 Electron 自带的「A JavaScript error occurred in the main process」对话框,盖在一次随后仍以全量下载完成的更新上面。`patches/electron-updater@6.8.9.patch` 携带上游的一行修复(electron-builder 提交 `5eed26b2a9cfd06a1dbe207b25a46ce2c0b05ae9`,PR #10021),直到有发行版带上它为止。`tests/electron-updater-multipart.spec.ts` 对着 `node_modules` 里的那份副本钉住这个行为,补丁在与不在都保持通过;真正来讨要这个补丁的是 pnpm——当某次升级让这条精确版本补丁变得无用或无法应用时,它会让安装失败。

**检查中断后在 1 秒和 3 秒后重试**，位于启动检查的 15 秒时限内，使用与下载相同的错误分类器。瞬时失败重试用尽后，macOS 保留原地安装能力；其他原地更新的致命错误，如 `ERR_UPDATER_CHANNEL_FILE_NOT_FOUND`，会让本次运行的剩余检查改用下载页层级。两者都报告原始的原生错误：即使备用读取的更新源指向当前构建，手动检查仍显示「无法检查更新」，该次响应既不会报告已是最新版本，也不会提供下载页更新。启动阻断必须有库已接受的候选。系统/灰度拒绝在原地更新层表示无更新；读取原始更新源不能推翻该拒绝或失败的检查。身份错误仍属于检查失败，不转入下载页。

### 强制更新

v2 清单可带 `minimumBuildSequence`：低于该序号的运行构建必须更新才能使用。其值必须为正安全整数，且不大于目标构建。只有旧 v1 使用 `minimumVersion`；v2 拒绝该字段，避免两套规则冲突。

| | Windows 和已签名 macOS 原地更新 | macOS 下载页更新 |
|---|---|---|
| **启动时** | UI 保持关闭，下载已接受的更新。失败时提供重试或退出；安装仍由用户决定。 | 阻断对话框提供下载或退出；两种选择都不会进入应用。 |
| **会话中** | 立即下载并弹一次对话框告知；可以推迟安装。 | 提示一次；下次启动阻断。 |

连不上的更新源会**放行**而不是关门——网络故障绝不能把人锁在自己的机器外面。这条线在发布时显式设定,此后自行延续,所以忘记加参数不会把它悄悄丢掉。

### 发布

发布读取构建后生成的发布清单，不读取源码版本或构建输入。对于编号为 101 的双平台构建，命令为：

```sh
pnpm exec tsx apps/desktop-shell/scripts/publish-update.ts --help
pnpm exec tsx apps/desktop-shell/scripts/publish-update.ts --release-manifest apps/desktop-shell/dist-app/release-manifest-b101-darwin-win32.json --notes notes.txt --no-prune
```

清单的 `kind` 选择协议：过渡包走 v1，普通构建走 v2。`--feed-protocol v1|v2` 断言该选择，不匹配就拒绝。`--channel mac|win|all` 选择平台，默认 `all`，每个选中平台必须有产物。单独构建的 Mac 与 Windows 包可以共享同一完整发布身份，分别发布；各平台已记录的字节仍不可变。上传前，发布者校验本地产物 SHA-512/大小，以及解包后的应用身份是否与清单一致。Windows NSIS CRC 验证归档完整性，不是发布者签名。

| 参数 | 行为 |
|---|---|
| `--minimum-build-sequence N` | 仅 v2；不大于目标序号的正安全整数。省略时各平台继承原下限；显式降低会输出警告。 |
| `--minimum-version VERSION` | 仅 v1 过渡包；保留旧版版本下限。 |
| `--republish` | 重试同身份、同字节。重新构建或签名后的不同字节需要更大序号。 |
| `--dry-run` | 校验并报告，不上传或切换指针，但仍通过 SSH 读取更新源状态和 Git 远端 tag，不是离线检查。 |
| `--no-prune` / `--prune` | 跳过清理 / 显式执行 v2 清理。默认只报告候选；v1 永不清理。过渡发布期间保持清理关闭。 |
| `--no-tag` | 跳过发布 tag 及其预检。 |

远端发布锁覆盖 live 状态检查、不可变上传、指针替换和回读。每次尝试拥有独立临时文件；已有产物只有字节一致才可复用。各平台的清单指针原子切换，但 macOS 与 Windows 不组成一个事务：失败时可能只有一个平台已发布。live 状态损坏或无法读取会使发布失败，不会被当成空源。HTTP 回读检查完整发布身份、产物条目和下限。

持锁期间，无论发布哪个协议，都按本次选中平台同时要求 `bridge.runtimeVersion <= v2.runtimeVersion` 和 `bridge.buildSequence < v2.buildSequence`。冲突会在备份、序号预留、上传或指针替换之前返回 `PUBLISH_REFUSED`。另一协议的更新源不存在时允许首次发布；无身份的旧源只能通过匹配的逐平台发布历史取得身份，不能猜测。另一更新源损坏或无法读取会使检查失败。

提交结果不确定时报告 `PUBLISH_UNKNOWN`，保留锁与恢复证据。再次发布前，先核实错误报告中的远端状态；不能仅因客户端命令结束就删除锁。成功发布以 `desktop-v<version>-b<sequence>` 为产物记录的 revision 打 tag。tag 冲突在上传前检查；发布后 tag 失败需要单独补救，因为更新源可能已经生效。历史版本 tag 不会移动。

首轮先将普通构建 N 发布到 v2，再让 v1 公开过渡包 B，虽然 B 的序号更早分配。v1 永久固定在 B，保留全部显式产物和历史 blockmap 依赖。v2 清理按构建序号排序；修复坏发布须使用新序号。静态主机提供 `/var/www/dsh-updates/{win,mac}` 和 `/var/www/dsh-updates/v2/{win,mac}`，不使用 BasicAuth。

发布者负责原生验收：使用原始旧包，在隔离的 macOS / Windows 安装中验证旧版 → 过渡包 → 普通 N → 同版本 N+1。Windows 的 `perMachine: true` 要求虚拟机或专用测试机器，另建用户并不足够。Squirrel 重启不保留 argv 或环境覆盖，因此隔离测试需要持久且受信任的旧 HTTPS 更新源映射；不能把测试地址写进生产包。单元测试与发布 dry-run 不能证明安装成功或签名连续性。

## 信任与签名

**macOS 构建由本项目自己持有的一张自签名证书签署。**`scripts/sign-mac.cjs` 在 `afterPack` 钩子里直接跑 `codesign`,因为 electron-builder 自己的签名过程用 `security find-identity -v` 过滤身份,未信任的自签名证书永远过不了这道过滤。`codesign` 没有这条规则;它真正要求的是身份所在的钥匙串必须在用户的钥匙串搜索列表里,所以脚本每次构建新建一个钥匙串、加进列表、签名,再在 `finally` 里还原搜索列表。身份默认从 `~/Library/Application Support/dsh-desktop-signing/dsh-desktop-signing.p12` 读取,除非 `DSH_MAC_SIGNING_P12` 与 `DSH_MAC_SIGNING_P12_PASSWORD` 另行指定;缺失时**构建失败**,`DSH_MAC_SIGN=0` 是显式索要未签名构建的方式。更新路径校验的就是这张证书,所以它不能轮换:它的指纹就在每个已安装客户端校验的 designated requirement 里。

它不是 Developer ID 证书,应用也未公证,所以由**浏览器**下载的副本,Gatekeeper 仍要求右键打开(或 `xattr -dr com.apple.quarantine`);由 Squirrel 装上的更新不带隔离属性,两者都不需要。Windows 产物未签名,SmartScreen 会弹未知发布者提示。Windows 包只做了交叉构建与结构校验——交付前务必在真实 Windows 机器上冒烟。

这也框定了更新源能承诺什么。TLS 认证服务器,清单里的 sha512 把产物绑定到清单,所以传输途中无法被做手脚。产物带的是本项目自己做的签名,不是操作系统会背书的那种,所以对 `/var/www/dsh-updates` 的写权限仍然等于对每个客户端下一个安装程序的写权限——macOS 客户端会拒绝由别的证书签出的 bundle,但对「给它的是这张证书签出的哪一个构建」没有意见。补上这一环要靠 Windows 的 Authenticode 与 macOS 的 Developer ID 加公证。

## 内置插件

**十四个插件随安装包分发,并在首次启动时自行挂载**,所以全新安装无需 pnpm、无需联网、无需 `dsh plugin add` 就已就位:

| 包名 | 版本 | 提供什么 |
|---|---|---|
| `@haoran/dsh-screenshot` | `0.9.0`,来自提交进本仓库的 tarball | `screenshot` 工具:渲染任意页面,登录墙后的页面也包括在内——截回来的图是一堵登录墙时,它变成一个问题,你的回答要么打开一个由你自己完成登录的窗口,要么复用这台机器上已有的登录,随后在那个站点自己的分区里重新截一次。没有这个回答就什么都不复用,cookie 的值从不作为工具参数或返回值出现,已存的登录在设置页的一个小节和 `/screenshot-logout <域名>` 里管理。它把像素连同一份说明这次渲染做了什么的报告交给 agent,页面用尽时间时交回一张部分截图,并在要求时把 PNG 写进工作区内;配置决定 cookie 罐、user agent(默认是稳定版 Chrome 的字符串,不是壳自己的)与由哪个后端渲染 |
| `@haoran/dsh-llm-permission-gateway` | `0.7.1`,来自提交进本仓库的 tarball | 一个审查模型,判断操作系统沙箱管不到的那些有副作用的工具调用,并代你回答沙箱自己弹出的越权申请。它对一次调用做什么,是按头上的围墙与会话的审批策略折出来的,不是按访问方式的名字:在仅可查看与工作区内修改下,不打开审查就什么都不审;在本插件贡献的自动审查那一行下,除本机读取之外的每一次调用都审;在完全权限下它什么都不决定——那种方式不问任何人,它在那里提的每一个问题都会变成你从未见过的一次拒绝。设置页的**审查设置**就是这个开关,它只够得着上面那两种带围墙的方式;输入框里的 `/review auto` 与 `/review manual` 是同一个,同一个小节还决定用哪个模型来审查。这个开关出厂是关的,存在自己的键上,0.4.4 之前打开过审查的安装不会把旧选择带过来。同一个小节里的**审查前先想多久**只给出所选模型自己报出的那几档。判决只有 `allow` 与 `ask` 两种:`deny` 会降级成摆到你面前的一个问题,用中文写明这次调用跑起来的代价。每一次审查只提供 `submit_verdict` 一个工具并强制调用它,结论只从这次调用里读;适配器拒收强制调用的路由会只提供、不强制地再问一次,并按思考档位被记下不再强制。子任务没有人可以答复——内核把每个被委派的会话都钉在什么都不问上——所以那里拿不准就由网关自己写一句话拒掉。两条红线编译在插件里,它决定一次调用的地方一律成立,包括审查关着的那两种带围墙的方式——在同一次调用里读凭据库并把数据送出这台机器,以及任何指向本插件自己的包目录、`$DSH_HOME/profiles` 或 `$DSH_HOME/settings.yaml` 的参数。它贡献的自动审查那一行,在访问方式控件里带完全权限那枚盾形图标;两处访问方式菜单里画成危险色的只有完全权限那一行——自动审查不上色,它没有围墙但仍然会问你。0.4.7 起,回答结束但读不出结论时在同一期限内再问一次;每次审查固定以 temperature 0 发出。0.4.10 把 temperature 改成配置项(出厂 0),重问因别的原因失败时记录保留第一轮的回答。0.5.1 起,没选过模型时审查跑在 `deepseek-official` / `deepseek-flash` 上,设置页的模型选择器总是停在一个具体模型上。0.5.3 把应用自己的目录列进审查提示——安装目录、`$DSH_HOME`,以及壳在 `DSH_DESKTOP_INSTALL_DIR`、`DSH_DESKTOP_USER_DATA_DIR`、`DSH_DESKTOP_LOG_DIR`、`DSH_DESKTOP_UPDATE_CACHE_DIR` 里点名的设置、日志与更新下载文件夹——并指示审查模型:认出一次调用要写入、移动、改名、删除或覆盖其中任何一处时答 `ask`,于是凡是网关审查的地方——自动审查下,以及打开审查后的两种带围墙的方式——这样的调用会转给你确认。这是给审查模型的指令,不是网关强制的检查,完全权限下什么都不审;写进 `$DSH_HOME/skills` 不在这条规则之内。0.7.0 起 `schedule_list` 与五个会话检索的只读工具(`session_search`、`session_event_search`、`session_trace`、`session_event_trace`、`session_event_read`)不经审查直接放行,`schedule_create`、`schedule_update` 与 `schedule_delete` 仍要审查。 |
| `@haoran/dsh-sidebar-autoscroll` | `0.1.1`,来自提交进本仓库的 tarball | 让侧栏跟着当前选中的会话。焦点进入输入框时——或输入框已聚焦、指针再次落进去时——工作区会话树把选中会话那一行滚进视野,每次手势只滚一次;那一行没有被渲染时什么也不做 |
| `@sumomok/dsh-balance` | `0.9.4`,来自提交进本仓库的 tarball | 账户余额与花掉了多少。侧栏底部一个 chip 显示当前会话所选模型归属的那个供应商还剩多少额度。本会话的花费是输入框下方 Token 用量药丸文案开头的那一段——`$0.12`,某个模型的 token 价格表一条都没覆盖到时再跟一句 `· N tok 未计价`——而那枚药丸点开的弹层里会多出本会话合计一行、模型或档位多于一个时每个模型与每个档位各一行,以及价格表未覆盖的那些 token 一行;这两个位不存在时,同样这些数字就自己占输入框下方的一行。浮层里另有一个供应商选择器,列出本部署当下能查到余额的那些供应商,以及该供应商的今日 / 本月 / 累计花费与各价格档位各占多少、一个**刷新**按钮,和一个**充值**按钮——对插件收录了控制台页面的那些供应商可见,点开走系统浏览器。价格只读,取自插件维护者在 `https://lhr.ink/dsh-prices/v1/prices.json` 发布的价格表,启动时取一次、之后每天一次,不带 key、cookie 或任何 id,也不跟随重定向;取到之前用上次取到的表,一次都没取到时用包里随附的表,其中带着 DeepSeek 截至 2026-09-10 公布的 CNY 与 USD 价格,已下线的那两个 Flash id 按实际为它们提供服务的模型计价。订阅额度路由(`kimi-coding`)上的 token 从不计价,记作套餐内。设置页的**余额**里有一个开关,把 chip 上的数字换成圆点,给正在共享或录制的屏幕用;它在保存那一刻就到达 chip,不用等下一次轮询;浮层、余额偏低的染色与本会话花费都照旧显示 |
| `@haoran/dsh-connection-banner` | `0.4.0`,来自提交进本仓库的 tarball | 连接正在重连期间,页面顶部的一条横幅——短暂的抖动不出声,断线过了几秒才现身,一恢复就立刻消失 |
| `@haoran/dsh-clickable-refs` | `0.6.1`,来自提交进本仓库的 tarball | 让助手正文可点击:每一次命中——POSIX 或 Windows 路径、UNC 共享、localhost/loopback URL——都经由 referent/open 这道 waterfall 缝打开,对可执行/脚本扩展名有一份拒绝名单,过期路径则降级为「未找到」。`bash` 与 `web_fetch` 卡片是 harness 自己的:终端输出里的路径不可点击,web-fetch 卡片里的 URL 是 harness 自己的链接 |
| `@haoran/dsh-vision-switch` | `0.4.2`,来自提交进本仓库的 tarball | 在当前模型不支持图片时发送一条带图片的消息,会经由手动切换模型走的那条同一通道把会话切到一个支持图片的模型,而不是宿主那个走不下去的拒绝;前提是那个模型所在的服务配置了凭据。只有图片算数:动手之前先把草稿里每个附件的种类解析出来,所以「文字 + 非图片文件」的草稿——一个 `.pcap`、一个 `.csv`——原样发出。若组合里点名的目标不在目录里或它所在的服务没有配置凭据,而别的所在服务配置了凭据的支持图片的模型还在,就出一张与宿主自己那张提问卡同形的卡片把它们列出来,一个模型一行:同一时刻只有一行在 Tab 序列里,方向键让焦点与选中一起走、Home 与 End 到两端,Enter 或空格选中当前焦点那一行,「切换并发送」才发送,Escape 或「取消」放弃这次发送且草稿原样留着。Enter 永远不发送。若支持图片的模型所在的服务都没有配置凭据,就原样发送,由宿主用自己的提示拒绝,草稿留在输入框里。若目录里一个支持图片的模型都没有,没有配置 DeepSeek API key 时就是这样,因为 DeepSeek 服务这时不列出任何模型,就不发送,草稿留在输入框里,输入框下方显示「当前没有可用的支持图片的模型」 |
| `@haoran/dsh-btw` | `0.3.0`,来自提交进本仓库的 tarball | `/btw <问题>` 就当前对话问一个岔开的问题。答案落在它自己的一张卡片里,并且此后对话里的每一次请求都看不到它:问题与答案就是这个命令自己的 `command/run` 与 `command/done` 事件,而唯一构建模型请求消息列表的那个函数 `Session.deriveMessages()` 从不走这两类事件,所以这条保证是结构性的,不是约定。它是走对话自己那条路由的一次请求,按这个长度的一轮计价,带着对话作为上下文——其历史以 agent 自己的系统消息开头——也带着对话的工具定义,好让对话里此前的工具调用读得懂,而它自己的指令不许为这个回答调用工具;你发问时仍在执行的工具调用会被略去。答案是整段出现的,不是一个词一个词地流出来,因为要流式就得有一个这个插件刻意不声明的会话事件。带工具调用标记的回答会被拒成「模型要求调用工具」而不是把标记原样显示出来,卡片也会记住你有没有把它收起 |
| `@haoran/dsh-mcp-servers` | `0.3.1`,来自提交进本仓库的 tarball | 外部 MCP 工具服务器,在设置页的「MCP」小节里添加:本机上一个以完整路径指名的程序,或一个 Streamable HTTP 地址。保存即连上,而它实际提供的那一组工具会被记成受信的那一组。删除会先在该行里问一句,并在你回答之前扣住其余控件。只有当有什么与这份记录对不上了,这一行才重新显示「等待确认」——命令、参数、工作目录、环境变量、URL 或请求头被改过,或者服务器改了它提供的工具——而且只扣住其中变过的和新增的工具,已勾选、服务器没动过的工具照常可用。服务器提供的工具也要逐个勾中它当前的措辞才会被注册,服务器改写了描述或入参 schema,该工具就退回待勾列表,而不是进入下一次请求。请求头的值与环境变量条目都可以填一个已保存凭据的名字来代替密文本身,而那个值从不进入设置文档。一次调用超出插件自己的单次预算时,报的是「等不到回应」并写明这个预算,而不是说服务器什么都没回。「修改」在服务器自己的卡片里打开它的各项,「全选」勾上服务器当下提供的每个工具,连接失败时用平白的话说出原因,错误本身在「详细信息」下面 |
| `@haoran/dsh-desktop-update` | `0.3.1`,来自提交进本仓库的 tarball | 设置页里的「更新」一页:正在跑的版本、有没有发布出更新的版本、它改了什么、上次检查的时间、一个「立即检查」按钮,以及发现了新版本时的「下载新版本」按钮，进度同时显示在这一页和「更多」旁。侧边栏状态显示检查、下载进度、失败与就绪；按可用操作即打开这一页；在那里按「重启并安装」会请求壳的[原生安装确认](#installation)。待更新的那个版本号哪里都不写——页面、那个按钮、它的无障碍名称都不写——这两处印出的版本号只有正在跑的这个构建自己的。它不取任何更新源、不校验签名、不写文件、也不重启任何东西——这四件都归桌面外壳,本插件只是向它发四个 loopback 请求,凭一个只有宿主那一半读得到的 token。没有这个服务的部署——比如服务器上的 `dsh web`——它一个页面一个按钮都不注册 |
| `@haoran/dsh-auto-compact` | `0.6.0`,来自提交进本仓库的 tarball | 在对话塞满之前按你选的点位压缩它:设置页「通用」下的一行,带一个开关和一个滑块,滑块读的是 40% 到 95%,量的正是输入框旁边那个用量圆环所报的同一个上下文窗口数字;旧版本保存的 20% 到 39% 按 40% 生效、也显示为 40%,因为低于这个比例时,后端保留原文的中文内容可能比比例还大,压不到比例以下。一个值管所有对话、所有模型。它在一轮的两步之间压缩——上一步的工具结果记下之后、下一次模型请求发出之前,只要那次请求会超过你设的比例——所以不会打断正在输出的回复或正在跑的工具,这一轮从摘要接着往下走;一轮最后一条回复之后不压。harness 自己的溢出兜底在请求实在装不下时仍会动手,那是这个插件开也好关也好都搬不动的地板。它的 `compactionPolicy` 服务答 `isEnabled(): false`,让压缩后端自己的步间监听让位,由插件在同一个时刻去问这个对话自己那台引擎的 `compactIfNeeded()`,所以一次失败不会在同一轮里重试:每个对话每轮最多失败一次。任务委派出去的子对话也会压,各自在自己的步与步之间压,各自退避。引擎在每一步之前按会话经 `agentPresets.serviceFor` 找,因为每个 preset 都把它装在自己的 realm 里,位子也只有在这次查找在某处成功之后才答 `false`。插件调用的是引擎本身而不是 `serviceFor` 交回的代理,所以 preset 里装在引擎旁边的工具结果裁剪器会生效。压掉什么、留多少归后端:先把每条超过 8,192 个字符的工具结果(最新那条也算)截成开头和结尾,再把保留尾(默认是消息预算的 16%)之前的历史压成一条摘要。压的过程中对话里显示一行**正在压缩…**,摘要落地后换成**上下文已压缩**并带条数与 token 数,按停止会取消摘要、这一轮以「已停止」结束 |
| `@haoran/dsh-office-preview-notice` | `0.3.0`,来自提交进本仓库的 tarball | 预览引擎还没装时,右侧边栏的文档标签页为 Word 或 PowerPoint 文件(`doc`、`docx`、`ppt`、`pptx`)显示的内容:两个按钮,一个用电脑上的默认程序(Office 或 WPS)打开文件,一个经本壳的 Office 引擎服务下载引擎,下载的确认、进度与失败都显示在同一处。引擎装好后它让位,由文档预览自带的 Office 渲染器预览文件。它的排序高于那个渲染器,不读取文件内容,也不提供纯文本视图;表格文件照旧在浏览器里预览。它的宿主那一半把引擎的 `NODE_PATH` 一项从服务端子进程继承的环境里删掉 |
| `@haoran/dsh-crash-resume` | `0.6.0`,来自提交进本仓库的 tarball | 崩溃恢复:服务端在一轮对话进行中意外退出后,下次启动把那一轮自动续上一次,并告诉模型当时在执行的工具调用已按结果未知关闭、重复可能只做了一半的操作之前先检查它现在的状态。当时在等你批准或回答的一轮、已经续过一次的一轮、会话有进行中目标的一轮,以及被壳主动停止打断的一轮不续跑,改在转录里留一行「已中断」,行末的「继续」文字按钮在你按下时续上那一轮;壳用「服务器环境」一节所述的哨兵文件标记这种主动停止。对话里,被退出打断的那一轮标题写「已中断」,不用对话自己的「已停止」,在设置里切换语言后不用重新加载就跟着变;本插件挂起或续跑过的那一轮下面不出现对话自己的「任务已停止」行;退出时输出到一半的回答保留对话自带的内联「已停止」小字。它是插件页上唯一不能停用、不能卸载的内置插件:开关置灰,提示**应用必需，不能停用或卸载** |
| `@haoran/dsh-data-location` | `0.2.2`,来自提交进本仓库的 tarball | 设置里的「数据与存储」一页:数据文件夹、终端是否也用它、上一次搬迁的结果,以及一个「更改位置…」按钮。每次检查和每次搬迁,页面都把所有工作区文件夹发给壳的数据位置服务;有对话正在跑一轮、子代理或后台任务时,它拒绝开始搬迁;打开文件夹选择器、检查文件夹、在自己的窗口里搬迁、从新位置重新打开应用,都由壳来做。不是壳启动的服务端没有 `DSH_DESKTOP_DATA_ENDPOINT`,在那里这一页不出现 |

它们是 [apps/desktop-server](../desktop-server/README.zh.md) 的普通依赖,所以 `pnpm deploy` 会把它们和服务端闭包的其余部分一起放进载荷的 `server/node_modules`,版本由携带它们的那个安装包钉死——一次更新分发的就是该次构建声明的版本。

**这个网关随包挂载;有围墙的时候,你不开口它就什么都不审。**它对一次调用做什么,是从内核已有的两个旋钮折出来的——操作系统管不管得住文件副作用,以及这个会话的审批策略还能不能把问题递到你面前——而不是看访问方式叫什么名字。仅可查看与工作区内修改头上有围墙,所以审查出厂是关着的:在**审查设置**小节里打开,或者用 `/review auto` 与 `/review manual`,买到的是被围住的会话仍然伸到墙外的那些调用的审查。在插件自带的自动审查那一行下,既没有围墙,又还问得到你,所以除本机读取之外的每一次调用都审,这个开关也够不着它。在完全权限下这道门什么都不决定:那种方式的 `never` 策略会在任何答复者看到之前就把每一次审批申请判成拒绝,所以它在那里提出的问题,到你这里是什么都没有,到模型那里则是一次你从未做过的拒绝。编排出来的默认值仍是 `workspace-write` 加 `ask`,新会话被钉住的还是它。真审的时候,这道门只审沙箱管不到的东西:`run_code` 的程序体(它跑在 harness 进程内的一个 worker 线程上),以及 `web_fetch`、`screenshot` 这类能力工具。`bash`、`pwsh`、`write`、`edit`、`str_replace_editor`、`terminal_open`、`terminal_send` 在各自的操作系统围墙还立着时不经审查直接放行,围墙不在的地方则照审。它还会代你回答沙箱自己弹出的越权申请——越权申请只有被围住的会话才提得出,而且要上面那个开关打开才由它来答:某次被围住的调用因为伸到墙外而被拒、agent 请求解除这次拒绝时,由同一个模型来决定,拿不准就把问题交还给你。判决只有 `allow` 与 `ask` 两种——`deny` 会变成一个带着模型理由的问题——所以只要问得到你,审查就只会多出提示,不会有无声的拒绝;被委派的子对话被内核钉在什么都不问上,那里没有人可以答复,拿不准就由网关自己写一句话拒掉。两条红线编译在插件里,配置也关不掉——审查关着的那两种带围墙的方式下同样成立,自动审查下也成立,而在完全权限下这个插件一行都不跑:在同一次调用里读凭据库并把数据送出这台机器,以及任何指向本插件自己的包目录、`$DSH_HOME/profiles` 或 `$DSH_HOME/settings.yaml` 的参数——按解析后的路径算,也按字面文本算(比如插件自己的包名)。读和写一样被拒,所以 `ls ~/.dsh/profiles` 也过不去。访问方式控件里列的是仅可查看、工作区内修改、插件自带的自动审查,以及完全权限;第三行写在插件自己的 patch 层里,而不是写在你的 profile 里,所以它恰好在这个 bundle 挂载期间存在。

**每个内置插件都以一条 `file:` 标识符指向 `apps/desktop-server/vendor/` 下的一个 tarball**,与声明它的清单放在一起提交;那个归档就是渠道:这十四个插件没有一个是从注册表装来的。下文那第十七个 bundle 名字 `@deepseek-ai/dsh-desktop-app` 既不是插件也不是 tarball——它是本仓库的一个 workspace 包,以 `workspace:*` 声明。`@haoran` 那几个插件哪里都没发布。`@sumomok/dsh-balance` 走在作者最新发布版之前。pnpm 为 `file:` tarball 记录 `integrity` 哈希,与注册表包完全一样,这正是 `pnpm deploy` 要求的东西,也是 GitHub 归档 URL 给不出的东西。升级其中一个意味着提交一个新的 tarball 并把它的标识符指过去。

**走在注册表之前,正是 profile 自己那份内置插件副本不只是重复、而是隐患的原因。**`dsh plugin add @sumomok/dsh-balance` 装到的是最新发布版,而它落后于这里分发的归档,于是一个 bundle 的两半会从不同地方解析——patch 层经 `resolveBundleDir` 安装目录优先,模块则按常规的逐级向上查找,先撞上 profile 自己的 `node_modules`。这一行来自一个版本,代码来自另一个版本;启动会如实报告而不去修它,见下文。

**十四个都带浏览器那一半。**包清单里的 `dsh.client` 才是让服务端为它组合出 `/plugins/<name>/client.js` 那一行的东西,`@haoran/dsh-screenshot`、`@haoran/dsh-sidebar-autoscroll`、`@sumomok/dsh-balance`、`@haoran/dsh-connection-banner`、`@haoran/dsh-clickable-refs`、`@haoran/dsh-vision-switch`、`@haoran/dsh-mcp-servers`、`@haoran/dsh-llm-permission-gateway`、`@haoran/dsh-btw`、`@haoran/dsh-desktop-update`、`@haoran/dsh-auto-compact`、`@haoran/dsh-office-preview-notice`、`@haoran/dsh-crash-resume` 与 `@haoran/dsh-data-location` 各自声明了它。构建的启动闸从载荷自己的清单读这条声明,而不是从一份名单读:每个有浏览器那一半的内置插件都必须出现在所服务的 index 所列的客户端模块里。其余的这次启动证明不了:profile 列了名字而 Loader 解析不了的 bundle 会被跳过,服务端 stderr 上多一行 `skipping profile bundle "<name>": …`,启动照常继续,所以打印出 URL 行的服务端仍可能缺着某个内置插件的 patch 层,或排在内置插件之后的那一层组合层。

**壳启动的是自己的 profile `desktop-shell`,并在启动服务端之前把它建出来。**`desktop-shell` 没有随附模板,所以没有谁会按需把它建出来,而服务端拒绝启动一个不存在的 profile;`src/profile-seed.ts` 先于服务端运行,写出 `initProfile` 会写的那三个文件——清单、`cordis.patch.yml`,以及 `pnpm-workspace.yaml`,后者的 `hoisted` linker 正是让日后安装的插件共用安装目录里那一份 cordis 的东西。清单列出 `@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-web-app`、十四个内置插件与 `@deepseek-ai/dsh-desktop-app`,于是 `loadProfile` 会应用它们各自的 `cordis.patch.yml` 层;它的 `dsh.profile.shipped` 点名这十四个,插件页据此列出它们;每个内置插件还会被链接进 `$DSH_HOME/profiles/node_modules`,即 Loader 从它解析插件标识符所依据的 profile 目录逐级向上就能走到的扁平兜底目录。每一次写入都是幂等的:已列出的名字不会重复添加,正确的链接原样保留,已存在的文件不会被改写,而下面的 web profile 同步是唯一会写入依赖条目、或改写壳自己写过的文件的动作。清单以 rename 写入,所以启动中途被打断也只会留下原来那一份。某次启动确实改动了什么、或让某个内置插件保持关闭时,向 `dsh-server.log` 写一行,否则不写。

**这个 profile 在 0.1.0-rc.32 之前叫 `desktop`,已装客户端在本次构建的首次启动时会被改名。**上游自己的 Electron 应用保留了那个名字——`apps/cli` 现在会拒绝其他任何调用方的 `--profile desktop`——所以 `$DSH_HOME/profiles/desktop` 会被整体改名为 `$DSH_HOME/profiles/desktop-shell`,一次目录 rename 就把清单、你的 `cordis.patch.yml`、`web-migration.json` 以及这个 profile 里的每一个插件一并带过去;里面的链接写的都是绝对目标,所以换到新路径照样解析得到。清单的 `name` 随之改写,而这个字段也正是判断目录归谁的全部依据:这个壳往那里写的是 `dsh-profile-desktop`,上游的应用写的是 `@deepseek-ai/dsh-desktop-runtime`,所以带着任何别的名字的 `desktop` profile 都原样不动。改过名的那次启动会记下 `renamed the desktop profile into place`。改名做不成时——新路径上已经站着别的东西——旧目录原地不动,日志如实说明,并播种一个全新的 `desktop-shell`:你留在 `web` 里的插件会由下文那道同步再搬进来一次,而改过的 patch 层、以及只装在旧 profile 里的东西,会留在旧路径上。

**那份清单里的最后一个 bundle 是本产品自己的组合层。**`@deepseek-ai/dsh-desktop-app`（[apps/desktop-app](../desktop-app/README.zh.md)）就是一份 `cordis.patch.yml`,装着出厂的 `dsh-base` 与 `dsh-web-app` 留给部署方去定的那些行,外加它自己的 `desktop-server-log` 一行所挂载的那一个插件模块。把它排在每一个内置插件之后,是因为它的行指向那些插件插入的行,而一行只能改写排在它前面的层插入的行;这个位置也让这里的一行盖过其上的每一个 bundle 层。已有 profile 缺了某个 `dsh.profile.shipped` 记录里没有的内置插件时——新构建新增的,或是之前的构建还没写过这份记录的 profile 里缺的任何一个——这个名字插在本层之前,而不是追加到末尾;记录里有的则保持缺席,因为那是插件页关掉的,但必需的内置插件无论如何都放回去;一次启动若发现有内置插件排在本层之后,就把本层挪到那个插件之后。它也不是永远的末位:同一次启动会把它从 `web` profile 迁移过来的插件追加在它之后,插件页装上的 bundle 也追加在那里。每一个 bundle 层之后还依次生效着三个用户层——`$DSH_HOME/profiles/desktop-shell/cordis.patch.yml`,然后是 `$DSH_HOME/cordis.patch.yml`,然后是任何 `--patch` overlay。下面按它所改的 id 逐行说明。`session-query-sqlite` 打开了对话正文的全文搜索:出厂组合包把它的 `openAt` 设为 `never`,所以侧栏搜索只匹配会话标题与工作区名;本层把它设为 `first-search`,索引落在 `~/.dsh/session-search/desktop.db` 这份持久文件上。启动时什么都不打开;一次运行里的首次搜索负责建立或对账索引,之后每次搜索只读发生过变化的部分。`llm-deepseek` 这一行把 `retryPolicy.backoff.maxDelayMs` 从出厂的十秒设为五分钟。这个数字是一个被限流的请求最长愿意等完的 `Retry-After`:`@deepseek-ai/dsh-llm-retry` 只在供应商给出的这段时长落在上限之内时才等下去续跑,而 `normal` 策略遇到超出上限的时长会转而让整回合带着限流错误失败——出厂的十秒对 DeepSeek 实际返回的 30 到 120 秒窗口就是这个结果。本地退避不随之改变,仍是五次重试、最长不到九秒,等待期间转录里逐秒倒数。想改动其中任何一行,都要在你自己的 patch 层里把整行重述一遍——以 id 为目标的 patch 会替换整个 `config`,所以重述搜索那一行必须把 `path` 一并带上,重述供应商那一行必须把 `retryPolicy` 一并带上。供应商这一行不设模型目录:选择器列出的是 `@deepseek-ai/dsh-llm-deepseek` 自己的 `DEFAULT_MODELS`,与上游出厂一致;之后任何一层写下的 `models` 表都会整表替换这份目录。`vision-switch` 这一行把 `target` 定为 `deepseek-official` / `deepseek-flash`,也就是 `agent-default-model` 让每个会话起步的那个模型,所以在不支持视觉的模型上发图片时,会话切到的是它本来起步的那个模型,而不是插件里编译进去的常量;它旁边重述了 `enabled: true`,这是该插件仅有的另一个字段。`llm-permission-gateway` 这一行重述权限网关的兜底路由 `provider: deepseek-official` 与 `model: deepseek-flash`,也就是这道门仅有的两个 required 字段:审查跑在网关的 `judgeProvider` / `judgeModel` 上,它们的 schema 默认值就是同一对,存下的路由没有适配器服务、或所选模型不提供那一档思考时,才回落到这一对。在网关设置页或 `/review` 里保存过判官选择,或从旧的 `settings.yaml` 导入过,都会把这一行的整份 config 写进 `$DSH_HOME/profiles/desktop-shell/cordis.patch.yml`,此后本层这一行就到不了那台机器。同一行还把 `plugin_manager` 加进网关的 `alwaysAsk`,并在旁边重述网关自带的 `browser_auth` 一项,因为这个字段会整体替换网关的默认表。`plugin-manager` 这一行把 `pnpmCommand` 设为壳在 `DSH_DESKTOP_PNPM` 里点名的 pnpm 启动脚本,把 `requiredModules` 设为 `@haoran/dsh-crash-resume`,与 `src/profile-seed.ts` 的 `REQUIRED_WEB_BUNDLES` 是同一份清单,并保留 dsh-base 的 `disabled` 表达式,所以上游的插件安装器和它的侧栏页保持开启;完整安排见下文「插件管理」一节。`office-kit` 没有行:出厂那一行保持开着,它的转换器用壳按需下载的引擎,见下面的「Office 引擎服务」。`ui-chat` 同样没有行:工作详情按对话设置表单自己的默认值起步,壳没有定义 `dshDesktop` 全局变量,所以是 `detailed`;在设置里保存过对话显示偏好的机器,照旧用 profile 自己的 patch 层里存下的值,`compact` 也在内。`desktop-product-telemetry` 与 `product-analytics` 是 dsh-web-app 的两行产品分析,它的表达式在 profile 名不是 `desktop` 时让它们保持关闭;本层直接设 `disabled: true`,于是无论那些表达式怎么改、profile 改成什么名字,都不会打开向 DeepSeek 的上报。`ui-settings-account` 与 `account-controller` 是 dsh-web-app 给所有客户端挂的 DeepSeek 账号登录和它调用的 `account` Remote;本层设 `disabled: true`,因为登录会存下 DeepSeek 平台凭据并向平台发请求,于是设置里没有「账号」一节,侧栏没有账号入口,模型引导只给 API key 编辑框;dsh-base 的 `deepseek-account` 与 `llm-deepseek-account` 两行按出厂保留,只在已经存有凭据时才访问平台。本层还插入了 `desktop-server-log`,把服务端自己的 logger 记录——每个插件的 error、info 与 warn,`auto-compact` 这类命名 logger 也在内——以 `[server-log]` 开头的行追加进 `dsh-server.log`;壳在 `DSH_DESKTOP_SERVER_LOG` 里把这个文件告诉服务器子进程,没有这个变量时这一行保持关闭。它还插入了 `tool-session-query`,挂载上游的五个只读会话历史工具(`session_search`、`session_event_search`、`session_trace`、`session_event_trace`、`session_event_read`)及其提示词段落,让模型能查出被压缩概括或修剪掉的细节,范围是它自己的会话和同一工作区的其他会话;它是 Host 行,所以每个预设的会话以及它们委派出的子会话都拿得到这些工具。

壳认不出的 profile 原样保留,启动照常继续,只是没有内置插件:解析不了的清单留给服务端自己的诊断,没有声明 bundle 列表的清单按手写编排对待,该放链接的位置上是真实目录则如实报告而不是删掉。profile 目录根本写不出来是启动唯一绕不过去的失败;日志那一行会说明,随后是服务端自己的诊断。

**本次构建撤下的内置插件,会从已经有它的 profile 里取回去。**服务端会跳过 `dsh.profile.bundles` 里解析不到的名字,并在每次启动时往自己的 stderr 写一行 `skipping profile bundle "<name>": …`;所以只是「不再随包分发某个包」的升级,会让旧构建播种过的每一个 profile 都留着那个名字、也留着那一行。`src/profile-seed.ts` 里的 `WITHDRAWN_WEB_BUNDLES` 列出这些包:一次启动会把这样的名字从清单里删掉,并移除它自己为它建的扁平兜底链接。只清理壳自己留下的东西:指向本次载荷以外任何位置的链接会保留,包只要仍能解析,它的 bundle 条目也会保留——你用 `dsh plugin --profile desktop-shell add` 装的副本原样留在那里,归属仍是把它放在那里的人。这样的副本是作者发布的那一版,不带本仓库为自己分发的 tarball 所打的改动。`@sumomok/dsh-edit-rerun` 是第一条:它出现在 0.1.0-rc.21 发布前的构建里,在该版本发布之前被撤下。`dsh-better-sidebar` 是第二条:它一直分发到 0.1.0-rc.32,0.1.0-rc.33 把它撤下,改用上游自己的 `ui-sidebar-right`。`dsh-at-file` 是第三条:它一直分发到 0.1.0-rc.33,0.1.0-rc.34 把它撤下,改用上游自己的 `@` 引用——输入框里的 `ui-reference` 菜单,由 `file-reference-local` 提供文件。`@haoran/dsh-plugin-updates` 是第四条:它一直分发到 0.1.0-rc.33,0.1.0-rc.34 把它撤下,改用上游自己的插件管理。`@haoran/dsh-default-model` 是第五条:它一直分发到 0.1.0-rc.36.1,0.1.0-rc.37 把它撤下,于是新会话从 dsh-base 自己的默认模型起步,选择器列出 `@deepseek-ai/dsh-llm-deepseek` 自己的目录。`@sumomok/dsh-quote-message` 是第六条:它一直分发到 0.2.2-rc.5,0.2.3-alpha.2 把它撤下,改用上游自己的 `message-quotes` 一行(`@deepseek-ai/dsh-message-quotes`)。

**你装进 CLI `web` profile 的插件,每次启动都会与桌面 profile 保持同步。**0.1.0-rc.17 之前的每一版启动的都是 `web`,而 rc.17 到 rc.22 的每一版建出的 desktop profile 里只有那一版的内置插件、没有你自己加过的东西;从这两类版本升上来,你自己的插件都还留在壳不再编排的那个 profile 里——此后你再装进 `web` 的插件,也会照同样的方式在下一次启动时抵达 `desktop-shell`。每次启动都会读 `~/.dsh/profiles/web/package.json`,取出它 `dsh.profile.bundles` 里每一个既不是那两个随附 bundle、也不是上面的内置插件、也不在撤下名单里、也还没被记过的名字:`~/.dsh/profiles/desktop-shell/node_modules/<name>` 会得到一条指向 web profile 自有副本的链接,只有在这个包能干净挂载的前提下,该名字才会被追加进桌面清单的 `dsh.profile.bundles`,web profile 为它声明的版本才会被抄进 `dependencies`,并记进下面这份标记文件。不安装、也不复制——包仍然只住在 web profile 那一处,所以 `dsh plugin --profile web add <包>@latest` 更新的仍是两个 profile 共同挂载的那一份,而一台没有包管理器的机器也不需要有。桌面 profile 里的 `web-migration.json` 是壳自己那份「同步了什么」的记录,`@haoran/dsh-plugin-updates` 读的正是这份跨组件契约:

```json
{
  "from": "web",
  "migrated": ["dsh-toolbox"],
  "defective": [{ "name": "dsh-broken", "kind": "entry-missing", "detail": "…", "at": 1756100000000 }],
  "removed": ["dsh-taken-off-desktop"],
  "dependencies": { "dsh-toolbox": "^1.2.0" },
  "permissionPatch": "removed"
}
```

只有 `from` 与 `migrated` 两个字段的旧版标记文件,读出来 `defective` 与 `removed` 就是空数组。没有 `dependencies` 的标记文件,出自一个不记录自己抄了什么值的构建;第一次读到它的那次启动,会为 `migrated` 里的每一个名字记下桌面清单此刻持有的值。只有一个 profile 迄今第一次跑同步——也就是完全找不到 `web-migration.json` 的那一次——才会把下面那段里的 `cordis.patch.yml` 与 `pnpm-workspace.yaml` 整份复制过来;此后每一次同步都对这两个文件原样不动,不会覆盖你此后做过的任何编辑。

**挂载不了的插件会被禁用,既不会被丢掉,也不会悄无声息地缺席。**一个还在开发中的包,可能是还没跑构建步骤的 git 安装、不再声明 `dsh.bundle` 的版本,或是服务端自己的 loader 在 import 时就直接抛错的东西——三种不同的现场情况。服务端会跳过这样的插件、照常运行,所以留在 `dsh.profile.bundles` 里的名字每次启动都会缺席,屏幕上却什么都不说。所以处在这类状态的名字会保留链接——可查看、可修复——但不进 `dsh.profile.bundles`,它的条目会挪进标记文件的 `defective` 列表,归为三种 kind 之一:`entry-missing`(清单的 `exports` 或 `main` 指的入口文件盘上没有——未构建的 git 安装就是这种)、`not-a-bundle`(装着的版本不再声明 `dsh.bundle`),或 `load-failed`(服务端没有加载它——从那次启动自己的输出里读出来,见下文)。日志那一行是 `disabled migrated <name>: <reason>`,一个名字一行,理由按 kind 各不相同。

**删掉桌面这一侧的链接是一次「移除」,不是丢失。**web profile 里那份副本还健康,而你把它在 `~/.dsh/profiles/desktop-shell/node_modules/` 下的链接删掉,这个名字就会挪进标记文件的 `removed` 列表——`removed <name>: no longer linked in the desktop profile; still installed in the web profile, so it will not return on its own`——并且留在那儿:一块墓碑,不会被自动重新同步回来。web 那份副本也没了的名字,则会被从标记文件里删掉,它的链接和壳为它抄进去的那条 `dependencies` 条目也随之删掉,见下文。

**你的 `web` patch 层会在第一次同步时跟着一起过来,除非你已经写过自己的。**只要 `~/.dsh/profiles/desktop-shell/cordis.patch.yml` 还是壳写下的那份空模板,web profile 的那份就会逐字节替换它——注释、`!!js` 表达式,一并带过来——`pnpm-workspace.yaml` 同理。一旦你改过桌面这一份,两个文件都不会被动,日志会点名该手工搬哪些插件的行:`skipped cordis.patch.yml: the desktop copy is already edited; carry the web profile's rows for dsh-toolbox over by hand`。任何情况下都不会做合并——patch 层是只有 loader 自己那套 YAML schema 才读得懂的东西,把两份合起来等于把那套 schema 再实现一遍。

**老版本壳当年抄进来的 `yolo-access` 预设表会被取回去,只取一次。**那次首同步把 `web` 层里有什么就整份带了过来,而在这套配对出身的那台机器上,那份东西正是 `permission` 预设表与 `llm-permission-gateway` 那一行——自 0.1.3 起,这两行都由 `@haoran/dsh-llm-permission-gateway` 自己的 bundle 层声明。网关那一行,patch 层写它的两种形态都会被取走——包自己那份 `- insert:`,以及一份以 id 为目标的副本所取的顶层 `- id:`——前提是它里面每个字段仍是随包分发的那个值。以 id 为目标的那一种才是值得取走的,而不是一份无害的重复:这样一条 patch 会替换整行的 `config`,所以一份只带着 0.1.3 那两个字段的副本,会一直把那条裁判路由钉住,并丢掉此后某个版本在自己那一行上设的任何东西。把网关行与别的行一起插入的条目,无论如何都不会被你弄丢——日志里点它的名,人留在原处。每一个 bundle 层都在你的 patch 层之前生效,所以这份抄件会把随包分发的那张表整个盖掉:在一个插件已按另一套顺序声明四行的构建上,访问方式控件仍按 0.1.3 的顺序与文案给出 0.1.3 的那几行。一次启动只在这样一行仍是当年抄过来的那一行时把它拿掉——每个字段、每个取值,不论当初按什么顺序写下——并把紧写在它上面、中间没有空行的那段注释一并带走。别的每一条条目、别的每一段注释都留在原处,`!!js` 表达式在内;`retired the permission preset table from cordis.patch.yml` 说的就是这件事。任何一处被你改过的行,包括网关那一行的裁判路由,都是你的,会留下:`skipped cordis.patch.yml: the permission preset table is not the one this shell wrote; left exactly as it is`。这个决定——包括仍是空模板的一层不经解析就得出的 `absent`——作为 `permissionPatch` 记在 `web-migration.json` 里,此后任何一次启动都不会再读这个文件。从未同步过的 profile 没有记录可写,于是每次启动读一次。

**0.1.0-rc.33 客户端存在 `~/.dsh/settings.yaml` 里的设置,会为服务端那次一次性导入先整理一遍,只整理一次。**从 0.1.0-rc.34 起,服务端首次启动时把这个文件改名为 `settings.yaml.imported`,再把每一段写进 id 与段名相同的 profile 条目;没有这个条目的段,或者带着一个该条目不当作实时设置的键的段,会整段留在改名后的文件里,之后没有任何东西再读它。所以在那个服务端启动之前,`src/settings-migration.ts` 先把文件移动成 `settings.yaml.pre-rc34`,即未经改动的原件,再把改写后的副本写回为 `settings.yaml`。`agent-presets` 改成 `agent-preset-registry` 的 `selectedDefault`,`code` 改名为 `ptc`;关掉过模式选择的客户端除外:它的新会话一直用部署默认的 `standard`,之后也照旧。`ui-theme` 写进 profile 自己的 `ui-theme` 条目,启动页读的就是它。已撤下的 `at-file` 段:关掉过 @ 引用的,把 `ui-reference` 条目关掉;它的精确文件名接在 `file-reference-local` 条目默认排除的十五个目录之后,写进 `excludedDirectories`;新的 @ 引用里没有按文件名隐藏的设置,所以这样的名字只会隐藏同名的目录。审查网关、自动压缩、MCP 服务器和余额这四段只留下各自插件接受的设置,而且每个值都要是插件接受的值。余额段的 `prices` 价格表也一并删掉:插件按维护者的只读价格源计价,存着的价格表它不读,只会为它打一条警告。`api.deepseek.com` 上的 `llm-deepseek.baseURL` 是这一版适配器不再使用的 chat completions 地址,删掉后改用适配器自己的地址;其他地址保留,窗口在应用载入后提示,告诉你它可能需要更换;这条提示在你关掉它之前一直留在记录里,所以应用载入之前就停下的启动,会在下一次启动时再提示。之前某次启动因为改动过而保留下来的审查网关 `- insert:` 行,会改写成带同样 config 的按 id 定位的行,因为网关自己的 bundle 已经插入了这个 id;这一行,以及 `config` 里没有 `alwaysAsk` 的任何按 id 定位的网关行,都会补上桌面层的 `alwaysAsk` 表。`web-migration.json` 存在却没有 `permissionPatch` 时,网关这几行要等到某次启动的播种已经把复制进来的权限行从补丁层里取回去之后才处理,免得一份播种过的副本先被改写成那一步认不出来的行;没有这个文件的 profile 从没收到过那些行,它的网关行在同一次启动里就补齐。每一个被删掉的值都连同原因记在桌面 profile 的 `settings-migration.json` 里(这是一份独立的记录,和 `web-migration.json` 并列),最后 `state` 变成 `done`。迁移在移动之后停下的那次启动,服务端启动时没有 `settings.yaml`,于是什么也不导入,这一次按 profile 的条目和随包默认值运行;下一次启动从 `settings.yaml.pre-rc34` 写出整理好的副本,交给服务端导入。服务端从不导入 rc.33 客户端留下的原样文件。另一个 profile 的服务端先导入过这个文件的,壳把 `settings.yaml.imported` 复制成 `settings.yaml.pre-rc34` 一次并整理它,让这个 profile 也导入一遍;读不了的 `settings-migration.json` 不会触发这次复制。这一步写的每个文件都只有你自己能读,因为这些设置里有 MCP 服务器的环境变量值。

**早先构建冻结进你设置里的 DeepSeek 模型表会被取出,只取一次。**直到 0.1.0-rc.36.1,本载荷的一个 bundle 层都在 `llm-deepseek` 行上设了 `models`;而从 0.1.0-rc.34 起,在模型页保存一次,或服务端导入一节 `settings.yaml`,都会把这一行组合后的整份 `config` 连同那张表写进 `~/.dsh/profiles/desktop-shell/cordis.patch.yml`,这个文件在每一个 bundle 层之后生效。所以紧接着设置迁移,`src/model-catalog-migration.ts` 会把那个文件里 `llm-deepseek` 行的 `models`,以及服务端即将导入的 `settings.yaml` 里 `llm-deepseek` 一节的 `models` 删掉,条件是它等于某个版本分发过的三张表之一——rc.34 到 rc.36.1 的、rc.32 与 rc.33 的、rc.20 到 rc.30 的——于是那里的选择器也和全新安装一样列出适配器自己的目录。你改过的表会保留并记录下来,模型页把它显示为**已自定义模型目录**,旁边是**恢复默认模型**。这一行的其余键都保留,存下的模型选择、思考档位、子智能体允许列表与审查模型也都原样不动,上游对它们也是如此。`settings.yaml` 要等 `settings-migration.json` 读到 `done` 才处理,因为在那之前那次迁移还可能把迁移后的副本写回来;在那之前每次启动也会再清一遍 profile 那个文件,因为那次没做完的迁移留在原处的 `settings.yaml` 会经服务端的导入连同那张表进到这个文件里。桌面 profile 里的 `model-catalog-migration.json` 记录每一次删除与每一张保留的表,读到 `done` 之后任何一次启动都不再查看,所以你之后再建的表会留着。紧接着,`src/account-catalog-migration.ts` 会把那个文件里 `llm-deepseek-account` 行的 `models`,以及服务端即将导入的 `settings.yaml` 里那一节的 `models` 删掉,不论值是什么,因为从 dsh-v0.2.1-alpha.4 起,只要这个字段还在,账号插件就拒绝加载。数据目录里已有 DeepSeek 账号登录、并且 0.1.0-rc.38 或更早版本的模型页保存过**DeepSeek 账号**那一项时,这一行会带着这个字段:那些版本在这个窗口里不提供账号登录,所以登录只可能是别的 DeepSeek 客户端存进去的;而它们保存这一项的任何一个字段时,都会把这一行组合后的整份 `config` 连同那张表一起写进去。这一步同样等 `settings-migration.json` 读到 `done`,把删掉的每个值记进它自己的记录 `account-catalog-migration.json`,所以 `model-catalog-migration.json` 已读到 `done` 的机器上它也照样运行,并且不把任何值改写成 `modelOverrides`:你为账号改过的目录只留在那份记录里。界面上不会提到这两次改动。

**迁移过来的插件一旦会被服务端拒收,就会照同一套办法从 bundle 列表里取出去。**那个包待在归你所有、而且你还会不断改动的目录里:清空或重装 `web` profile 会让链接悬空,而在那边升级这个包,可能把它换成一个根本不再是插件 bundle 的版本。所以每次启动都会拿 `migrated` 里的每一个名字对着同一个 `bundleDefect` 重新核对,并按核对结果把它禁用为 defective、立成墓碑归入 removed,或者彻底不再追踪——`dropped migrated dsh-toolbox: no longer resolves in the web profile; removed its dependencies entry "^1.2.0"` 是唯一没有任何东西可留的情形:桌面这边的链接与 web 那份副本都没了,所以壳会删掉那条链接和它抄进去的那条 `dependencies` 条目——这条条目只要还在,上游的插件页就会把它列成一个解析不到的插件。值不是标记文件当初记下的那一个的条目归你所有,这一次和此后每一次启动都原样保留,那一行改说 `kept its dependencies entry`;壳准入这个名字时桌面清单里就已经有的条目也一样——标记文件不为它记任何值,不管那个值是什么。更早的构建丢掉一个名字时留下的条目,会在第一次读到那个构建的标记文件(没有 `dependencies` 的那一份)的那次启动时删掉,前提是 web profile 仍列着这个名字、这个名字不在标记文件的任何列表里、不在 `dsh.profile.bundles` 里、对这个 profile 哪儿都解析不到,并且条目的值仍是 web profile 现在声明的那一个:`skipped dsh-toolbox: not installed in the web profile (…); removed its dependencies entry "link:…"`。更早的构建为一个 web profile 已经不再列出的名字留下的条目——`dsh plugin --profile web remove` 之后,或者 web profile 被整个删掉之后——会保留,因为没有任何东西能表明它是壳写的;在你把这个键从 `~/.dsh/profiles/desktop-shell/package.json` 的 `dependencies` 里删掉之前,插件页会一直把它列成一个解析不到的插件。你后来自己接管的名字会保留它的条目:无论那是 `dsh plugin --profile desktop-shell add` 装的副本、你自己在那个路径上建的链接,还是本次构建开始随包分发的包。不做检查的是「在更老的 harness 下装的插件是否配得上这一版」:它未满足的 peer 会逐级落到本安装修复的扁平兜底目录,所以它共用本次构建的那一份 cordis,但它的代码是否对得上本次构建的 API,这里没有任何东西答得上来。

**服务端没有加载的迁移插件,会从那次启动自己的输出里被记下来,之后一直关着。**准入能拦下未构建的安装和不再是 bundle 的包,却拦不住服务端拒绝一个插件的每一种方式——现场案例是一个提交了 `src/*.ts`、完全没有 `lib/` 的 git 安装,报错是 `Cannot find module '…/lib/index.js'`;兼容检查也会拒绝 `@deepseek-ai/dsh` peer 范围不含当前构建的包。服务端对这些情况都会报告,然后不带这个插件照常运行,报告落在三种 stderr 行之一:启动审计块里的一行 `<id> (<name>): failed to import`;`<bin>: skipping profile bundle "<name>": <reason>`;或者 `<bin>: disabling profile plugin row "<id>": <reason>`,它点的是行,所以壳会到每个迁移包自己的 bundle 层里按 id 反查。审计块可能在 URL 行之后才到,所以壳在服务端运行期间读两个流的每一行。这个壳迁移过的名字会带着 kind `load-failed` 挪进 `defective`、移出 `dsh.profile.bundles`,壳记下 `disabled migrated <name> after it failed to load (<detail>); it stays off from the next launch`;这次启动不带它运行,也不会重启。import 失败的 detail 只有 `failed to import`:真正的 import 错误进服务端自己的 logger,而 `desktop-server-log` 这一行会把它的记录追加进 `dsh-server.log`,在这一行挂载之前记下的 error 也在内。在打印 URL 行之前就退出、且输出里点了某个迁移插件名的启动,会再启动一次,日志是 `disabled migrated <name> after it failed to load; retrying startup`;输出里点不到名的模块,或者第二次仍然失败,都会走到原来那个启动失败页。

**没有任何界面显示 defective 或 removed 的插件。**`dsh-server.log` 里记下它的那一行是它唯一出现的地方。要把一个带回来,就从 `~/.dsh/profiles/desktop-shell/web-migration.json` 的 `defective` 或 `removed` 里删掉它的条目;下一次启动时它若能挂载,就会被重新接纳。

**桌面端的 profile 与 CLI 的是分开的,harness home 的其余部分不是。**会话、凭据与模型设置都在 `$DSH_HOME` 根上,所以终端里的 `dsh web` 与桌面窗口读到的是同一批。分开的是挂载了哪些插件:`dsh web` 编排的是 `$DSH_HOME/profiles/web/`,桌面端从不写它。要让 CLI 也有这几个插件,就在那边用 `dsh plugin --profile web add <包>` 自行安装。反过来,上面这十四个在桌面 profile 里已经有了,其余的也由上面那个同步持续搬过来;此后你再加进 `web` 的插件,要么在你下次启动时自然抵达 `desktop-shell`,要么用 `dsh plugin --profile desktop-shell add <包>` 立刻装进桌面 profile,它列在 `~/.dsh/profiles/web/package.json` 的 `dependencies` 里。

**如果你在这版之前自己装过其中某个插件**,profile 自己的 `node_modules` 里仍留着那一份,Loader 会先找到它,而 patch 层依旧来自载荷。启动会如实说明——`warning: profile copy @sumomok/dsh-balance@0.4.0 shadows the shipped 0.9.4 module`——但什么都不改,因为 profile 的依赖归安装它的人所有。`dsh plugin --profile desktop-shell remove <name>` 会去掉 profile 里那一份、留下分发的那一份,也就是全新安装本来的状态。

**要关掉其中一个,就用插件页上它的开关。**插件页在**已安装**下列出这十四个,带**内置**标签、整个插件的开关、版本,以及各自带开关的组件行,不提供卸载。每次启动都会把这十四个名字写进 `~/.dsh/profiles/desktop-shell/package.json` 的 `dsh.profile.shipped`,而开关只把名字从 `dsh.profile.bundles` 里删掉,所以之后的启动看到它在记录里,就让它保持关闭;看到它被重新打开,就让它保持打开。指向载荷的链接保留,所以关着的时候新构建的版本也会到达它。`@haoran/dsh-crash-resume` 是例外:桌面组合层把它写进 `plugin-manager` 行的 `requiredModules`,所以它的开关和它组件行的开关都置灰,没有卸载,页面提示**应用必需，不能停用或卸载**;之前把它关掉的 profile,下次启动会被重新打开。在下面这个 patch 层里停用它的 `crash-resume` 行仍会把它关掉,而插件页与 `plugin_manager` 工具都无法再把这一行打开;从文件里删掉这一行才行。在这个 patch 层里重述 `plugin-manager` 行的 `config` 而不带 `requiredModules`,同样会去掉这把锁,因为 patch 替换的是整个 `config`。只想关掉其中一个组件,就在 `$DSH_HOME/profiles/desktop-shell/cordis.patch.yml` 里禁用它那一行——截图工具是 `screenshot`,余额 chip 是 `balance`:

```yaml
- id: screenshot
  disabled: true
```

`@` 提及文件与会话不是内置插件:那是上游的 `ui-reference` 一行,在同一个文件里用同样的办法禁用。

**网关是唯一一个不该单独禁用其行的内置插件。**它的 patch 层贡献了两行——门本身,以及那张加入自动审查的预设表——单独禁用门这一行,会让那一行留在控件里而背后空无一物:一个以审查命名的方式,做的却是把沙箱关掉而什么都不审,严格差于完全权限——后者至少还有 `never` 这条审批策略,把沙箱本会提出的申请直接拒掉。先把会话切到别的访问方式;若还想让它从控件里消失,就在你自己的 `cordis.patch.yml` 里重述 `permission` 行的 `presets` 而不带 `yolo-access`——以 id 为目标的 patch 会替换整个 `config`,所以那次重述必须把你要保留的预设一并写全。

## 渲染服务

**壳把自己的 Chromium 借给服务端**,所以截图不取决于这台机器上装没装 Chrome 或 Edge。在启动服务端之前,主进程在 `127.0.0.1` 与一个临时端口上打开一个 HTTP 监听、生成一个 32 字节的 token,并把两者放进那一个子进程的环境——`DSH_DESKTOP_RENDER_ENDPOINT` 与 `DSH_DESKTOP_RENDER_TOKEN`,绝不放进壳自己的 `process.env`,所以用户启动的任何别的进程都继承不到。`@haoran/dsh-screenshot` 每次调用都去读它们。两个都读不到的 harness 改用系统上的无头浏览器渲染,这也正是所有非桌面安装的做法;监听没能打开的那次启动会记一行日志并照常继续,它的截图走的是同一条退路。

渲染请求是 `POST /render`,带 `authorization: Bearer <token>`、`content-type: application/json`,以及请求体 `{ url, width, height, fullPage?, delayMs?, timeoutMs?, onTimeout?, blockHosts?, headers?, cookies?, userAgent?, partition? }`;下面那三条登录路由带同样的两个头,以及各自的 JSON 请求体。`POST /render` 可能得到的全部回答:

| 回答 | 何时 |
|---|---|
| `200 image/png` | 截图本身,PNG 字节,尺寸正好是请求的视口——或者,对一个发了 `onTimeout: "capture"` 的请求,是期限越过时页面已经画出来的那一帧 |
| `400` | 不是 JSON、不是对象、请求体超过 64 KB、某个字段类型不对、`width` 或 `height` 不在 16–4096 内、`delayMs` 不在 0–10000 内、`timeoutMs` 不在 1000–120000 内、`onTimeout` 不是 `fail` 或 `capture`、某个 `blockHosts` 条目不是主机模式或命中了页面自己的主机、`url` 不是绝对 URL、某个 `headers` 或 `cookies` 条目越界或不合它的文法,`userAgent` 为空、超过 512 个字符、不是一个头部值,或 `partition` 不是字符串、超过 278 个字符 |
| `401` | 缺少或写错 bearer token |
| `404` | 四条路由以外的任何路径或方法 |
| `422` | 格式正确但 scheme 不是 `http`、`https` 或 `file` 的 URL,在 `file:` URL 上带了 `headers`/`cookies`,`partition` 落在 `persist:dsh-render-login-<registrable-domain>` 之外,或在 `file:` URL 上、在 `cookies` 旁边带了 `partition` |
| `500` | 页面加载失败或截图失败;这一行带着 Chromium 的错误码 |
| `503` | 已经受理了四个请求 |
| `504` | 该请求越过了自己的期限且没有像素可答;这一行说出渲染当时在等什么 |

每个失败响应体都是一行 `text/plain`,因为读它的是一个工具,它会把这句话引进模型看到的消息里。

**每一个真的开始渲染过的回答都带着一份报告**,放在 `x-dsh-render-report` 上:整份记录以 JSON 形式、按「`decodeURIComponent` 能原样还原」的方式做百分号编码,出现在 200、拒绝一次失败渲染的 500,以及 504 上。而一个根本没有开始渲染的拒绝——校验的 400 或 422、401、404、503——不带它。之所以放在响应头而不是响应体里,是因为最需要它的那两个回答的响应体已经被占了;调用方无论渲染以哪种方式结束,都读同一个结构。

| 字段 | 它说什么 |
|---|---|
| `version` | `1`;不认识这个数字的读者应当忽略其余部分 |
| `outcome` | `complete`、`timeout`(504 与部分截图的 200 都是它)或 `failed` |
| `phase` | `queued`、`navigating`、`loaded`、`delaying`、`measuring`、`resizing`、`capturing` |
| `elapsedMs`、`deadlineMs` | 该请求被受理了多久,对照它当时运行在哪个期限之下 |
| `requestedUrl`、`mainDocument` | 请求的是什么,以及主框架最终落在哪里的 `{ url, status, redirected, title }`——在它报告导航之前是 `null` |
| `loadEventFired`、`firstPaint` | load 事件有没有触发,以及窗口有没有画出过一帧 |
| `requests` | `{ total, completed, failed, pending, blocked }`,统计真正上了线的请求,以及单独统计被 `blockHosts` 取消的那些 |
| `pending`、`failed` | 各至多 5 条:最旧的在前的 `{ url, type, ageMs }`,以及按失败顺序排的 `{ url, type, error, status }` |
| `hosts` | 至多 5 条 `{ host, pending, failed, blocked, maxAgeMs }`,在飞行中的最多的排在最前——这正是调用方该填进 `blockHosts` 的东西 |
| `console` | `{ errors, warnings, samples }`,其中至多引用 3 条错误消息 |
| `mainFrameError`、`renderer` | 来自 `did-fail-load` 的 `{ code, description }`,以及来自渲染进程的 `{ gone, unresponsive }` |
| `capture` | 这个回答所带像素的 `{ partial, width, height }`,不带像素时为 `null` |

**这套编码把 `%` 也转义掉**,这个响应头与 `x-dsh-render-landed-url` 都是如此,于是上线的东西正好是 `decodeURIComponent` 的逆:否则一个带 `%20` 的 URL 会带着一个空格回来,而一个带裸 `%zz` 的 URL 会让读取方的解码抛错、把整个值都赔进去。读这两个响应头的一方都要解码;别处不会,因为这两个头都不会被直接当作 URL 使用。

这个响应头是靠构造方式定死上界的,而不是截断到某个长度——被截断的头是谁也解析不了的 JSON:每个列表都限了条数,每个 URL、主机与标题限在编码后的 96 字节、每条消息限在 160 字节,每个被截的字符串都以省略号结尾。所有列表都填满时,这个头是 4.2 KB,在 6 KB 的天花板之下。上界数的是编码后的字节而不是字符,所以一个 URL 与标题是中文的页面、或者一个满是转义的页面,同样落在这个天花板之内——在那里,一个可见 ASCII 之外的字符要花三个字节,一个 `%` 也一样。

**期限属于请求自己。**`timeoutMs` 从受理时刻起算,取值 1000 到 120000;不给这个字段的请求拿到 25 秒,也就是这个字段存在之前写的每一个调用方拿到的数。越界的数会被拒绝而不是被悄悄挪动,因为一个要了三分钟、却被默默给了两分钟的调用方,会按它发出去的那个数装好自己的 abort,并在答案到达之前先放弃。给了这个字段的调用方则反过来持有这段关系:`@haoran/dsh-screenshot` 把自己的 fetch abort 装在 `timeoutMs + 5000` 上,所以壳的回答总是先到。

**`onTimeout: "capture"` 把一次越过的期限变成像素。**在期限那一刻,壳对窗口已经画出来的东西做一次 `capturePage()`,并以 200 回答这张图,同时带着 `outcome: "timeout"` 与 `capture.partial: true`——一个头像卡住的页面通常已经把其余部分排好版了,那张图加上这份报告,是比一句话更好的答案。只有主动要了它的请求才可能收到部分截图,所以把 200 读作「这就是加载完的页面」的调用方永远不会读错。这次截图上限 3 秒,而这次渲染无论如何都被放弃;它失败或超过上限时,回答就是那个照旧的 504 加它的报告。队列在期限越过的那一刻就往前走,而不是等截图结束,所以一次卡住的截图只耽误它自己。

**`blockHosts` 就是报告点名的那个补救办法。**它是至多 32 条主机模式的列表——精确主机,或匹配该后缀的子域(不含后缀本身)的 `*.suffix`,每条至多 253 个字符,匹配时不分大小写——命中的请求在 `onBeforeRequest` 里于发出之前被取消,并计入 `requests.blocked`。命中当前被渲染页面自己主机的模式会被一个点名它的 400 拒绝,因为一次把自己文档取消掉的渲染只会失败,且说不出任何理由。这是壳唯一注册的阻塞式 `webRequest` 钩子,而且只对真的带了这个字段的请求注册:没写 `blockHosts` 的渲染,时序与没有这个特性时完全一致。

**一个请求可以带上页面所需的会话。**`cookies` 是至多 32 条 `{ name, value, domain, path?, secure?, httpOnly?, expirationDate? }` 的数组——成员就是 Chromium 自己的那一套,所以调用方从浏览器里导出什么就发什么——在加载之前设到这次渲染自己的 session 上。它们不只覆盖文档,也覆盖页面的子资源,这正是要害:一个图片全部 401 的已登录页面,不是任何人想看的那个页面。`domain` 是必填的,每条 cookie 的作用域由它决定,所以一个请求可以带上页面要访问的每一台主机的 cookie;`path` 默认是 `/`,而不是 RFC 6265 的默认路径——那是 cookie 被存进来的那个目录,而不是整个站点:停在 `/app/issues/` 的 cookie,页面发往 `/api/…` 的请求一个也碰不到。`headers` 是 name→value 的映射,只挂在主框架那一次导航上,这正是 bearer token 或 Host 覆写需要的位置;`cookie` 头会被指名拒绝并指向 `cookies`,因为那样送进去的 cookie 只覆盖文档、覆盖不到文档里的任何东西。cookie 与头部合起来受同一组边界约束:最多 24 个条目、共 8 KB,名字必须是 HTTP token,头部值限于可见 ASCII 加空格与制表符(换行会凭空追加一个谁也没发过的头,因为 `loadURL` 把它们当作一整个以换行分隔的字符串),cookie 值限于 RFC 6265 的 cookie-octet。拒绝信息从不把 cookie 的值回引出来,因为那个值正是这个字段要携带的凭据。

**每次渲染各自持有一份 cookie 存储。**窗口的 partition 名字带一个新的 UUID,且没有 `persist:` 前缀,所以这个 session 随窗口创建、只活在内存里、随窗口销毁:凭据由调用方提供,壳自己一个也不留,上一次渲染的 cookie 下一次读不到,也没有任何东西落到磁盘上。后半句由 smoke 证明而不是假设——先带着会话 cookie 渲染一次,再对同一个 URL 不带 cookie 渲染一次,站点照旧用它的登录跳转来回答。唯一的例外是点名了登录 partition 的请求:它在那份持久存储里渲染,那是唯一会落到磁盘上的渲染会话。

**一个挡在登录墙后面的页面,要等用户登录过它之后才截得到。**从空的开始的 partition 只会把它渲染成未登录的样子,而它的 cookie 谁也没导出过、填不进 `cookies`。`POST /login-grant` 收 `{ url, partition }`,答 `{ nonce, expiresInMs }`,它自己不开任何窗口。url 的主机必须是这个 partition 的可注册域或它的子域,否则这次授权会被拒绝,因为一对对不上的组合会把一个站点的 cookie 记在另一个站点的名下。nonce 一次性、可花 30 秒,同时最多有 8 个未花掉——再要就是 503。

**`POST /login` 收 `{ nonce }`,并在用户关掉窗口时答 `{ landedUrl, sameSite }`。**页面与 partition 在铸出 nonce 的那一刻就定死了,所以这个请求体里没有任何东西能选它们。同一时刻只开一扇窗,第二个调用得到 503,而且这一步在花掉 nonce 之前检查,所以重试的调用方手里那个 nonce 还在。不认识的、已经花掉的或者已经过期的 nonce 得到 403;504 说的是十分钟的登录期限过了,或者壳正在退出。

**`DELETE /login-sessions` 就是退出登录。**它收 `{ partition }`,对它调用 `clearStorageData()`——cookie、缓存,以及 Chromium 为一个 partition 保存的每一种存储后端——并答 `{ partition, cleared: true }`。这四条路由接受的 partition 只有 `persist:dsh-render-login-<registrable-domain>` 一种,域名小写、由调用方自己算出,所以调用方既读不到也抹不掉用户自己那扇窗所在的 partition。

**登录窗口是可见的,并且说出正在问你的是哪个站点。**它的标题被锁在当前源上,`did-navigate`、`did-redirect-navigation`、`did-navigate-in-page` 与 `page-title-updated` 每一个都重新锁一次,最后那个的默认行为被取消,于是页面写不了自己的标题;它是 `resizable: false`,这也正是壳用来把应用自己那扇窗与其余每一扇分开的东西。权限请求、权限检查、下载与声音照渲染窗口那样一律拒绝,devtools 保持关闭,`sandbox`、`contextIsolation` 与「没有 Node 集成」原样不动。放松的只有两处:页面要开的窗口变成这同一扇窗的一次导航,而不是被丢掉,于是一次 OAuth 交接能走完全程、始终没有第二扇窗打开;以及对话框是可用的,因为真实的登录页要靠 `alert()` 与 `confirm()` 报出密码错了,而这扇窗用户正看着。

**登录 partition 是这个服务唯一允许留存的东西。**它的值躺在应用 userData 目录下、Chromium 自己那份加密的 profile 存储里;壳里没有任何东西去读其中的 cookie 值,也没有任何一条路由把它返回出来。点名了 partition 的渲染不带自己的 `cookies`,因为把调用方自己的 cookie 罐写进一个活得比这次请求更久的存储,等于替它保存一份凭据。

**`userAgent` 决定这次渲染自称是谁。**Electron 自己的默认值是 `…Chrome/150.0.7871.224 Electron/43.4.0 Safari/537.36`,它等于告诉 agent 看的每一个页面:看你的是这个壳——有些站点还会因此回一个不一样的页面。写了这个字段的请求会在加载之前把它同时设到 session 与 web contents 上,于是文档、它的子资源以及 `navigator.userAgent` 报的都是它;没写的请求保持默认值。它必须是一个非空、至多 512 个字符的头部值。

**当主框架最终落在请求所指之外时,`200` 会说出它落在哪里**,放在 `x-dsh-render-landed-url` 上,与报告用同一套百分号编码,并截到 96 个字符。一张登录页的截图是「正确地渲染了错误的页面」,而像素本身说不出它是哪一种;插件把这个响应头变成工具结果里的一句话,点名 `cookies` 与 `headers`。主框架停在原地时不发这个头,比较的是归一化之后的 URL,所以 Chromium 给源地址补上的那个斜杠不算重定向。

**截图的尺寸就是请求的尺寸。**`capturePage` 返回的位图带着显示器的缩放系数——Retina Mac 上是 2,多数 Windows 机器上是 1——所以同一个 1440x900 的请求本会在两边给出不同的图像。窗口保留它原本的缩放系数,因为强制指定是一个进程级开关,会波及用户自己那个窗口;截图则在编码之前被缩放到请求的 CSS 像素:整页截图缩放到请求的宽度与它测得的高度。把一张 2x 的截图降采样,不会损失 1x 渲染本来就有的任何东西。

**504 会说出页面当时在等什么**,好让调用方分得清是一张卡住的图、一个死掉的代理,还是一个卡死的渲染进程。这一行说出渲染当时处在哪个阶段——在排队、在加载页面,还是已经越过 load 事件、正在等 `delayMs`、测量、调整窗口大小或截图——而在页面还没加载完时,它还会说出主文档的 HTTP 状态码、主框架最终落在哪里(当那不是请求所指的地址时),以及最多三个仍在飞行中的请求及其 Chromium 资源类型:`render timed out after 25000ms: main document 200, load event not fired, 7 requests pending: [image] https://www.gravatar.com/avatar/…, [image] …, [script] … (+4 more)`。每个 URL 截到 96 个字符,整行截到 500 个字符,后者正是 `@haoran/dsh-screenshot` 引进模型消息里的长度;报告响应头以结构的形式说同一件事。渲染本身不因这一切改变:壳是从主进程事件——`did-navigate`、`did-redirect-navigation`、`page-title-updated`、`ready-to-show`、`did-fail-load`、`console-message`、`render-process-gone`、`unresponsive`——与 session 上那几个非阻塞 `webRequest` 钩子读到这些的,它们只观察请求,不扣住请求。

**每次渲染都拿到一个与应用自己那扇窗毫无共享的隐藏窗口。**它的 session 没有 `persist:` 前缀,所以只活在内存里、随窗口一起消失:被渲染的页面读不到也写不了用户正在用的那扇窗的 cookie、存储与缓存,它存下的东西也活不过这一个请求。点名了登录 partition 的请求改在那份持久存储里运行,而这张清单上的其余每一条对它照旧成立。没有 Node 集成、没有 `webview`、没有 devtools;每一个权限请求都被拒绝,页面试图发起的每一次下载与每一次开窗也都被拒绝。对话框被禁用,于是 `alert()`、`confirm()`、`prompt()` 既不会在一扇用户看不见的窗口上弹出原生模态框,也不会把它背后的页面线程堵住;窗口是静音的,于是自动播放的 `<audio>` 元素传不到扬声器。窗口在响应时、加载失败时与期限到时都会被销毁。

**边界在哪**:同一时刻只渲染一个,同时最多受理四个请求(一个在渲染、三个在等),期限从受理时刻起算而不是从渲染开始时算——用的是请求自己的 `timeoutMs`,默认 25 秒、至多 120 秒——以及在那个期限上给部分截图的 3 秒。`fullPage` 截图会测量 `document.documentElement.scrollHeight` 并把窗口调到那个高度,夹到 8192 px 为止,因为无限滚动的文档报出的高度会在测量过程中一直变大。

**三条机制框定了谁够得着这个服务。**监听绑在 loopback 上,机器外的东西根本连不上。token 以常数时间比较,所以扫到端口的本地进程没有 token 也用不了这个服务。从不发送任何 CORS 头,同时四条路由以外的任何路径与方法一律答 404,于是 `authorization` 头与 JSON content type 逼浏览器发出的预检被拒绝——这正是把用户自己浏览器里的页面挡在外面的东西。

构建之后,这条命令检查单元测试够不着的那一半——隐藏窗口到底画不画:

```sh
pnpm --filter @deepseek-ai/dsh-desktop-shell run build:ts
pnpm --filter @deepseek-ai/dsh-desktop-shell run render-smoke
```

它在真实的 Electron 里渲染一个本地文件,检查截图尺寸无论显示器缩放系数是多少都正好是请求的视口、整页截图确实比它更高,以及 401、422 与 500 三种回答。有一个用例起一个站点:任何没有会话的访问都被重定向到它的登录页,并在真实 Chromium 上核对三种结果——不带会话时回答里有落点响应头,带 cookie 与带 header 时都没有。下一个用例把页面放在 `/app/issues/` 下,一张图在它旁边、另一张在 `/api/` 下,断言的是这个站点收到了什么,而不是回来的像素:cookie 出现在全部三个请求上,而额外的 header 只出现在那次导航上、两张图都没有。一个调用 `console.error` 的页面证明 `console-message` 与页面标题确实进到了报告里。其余用例让页面去请求一个本地监听——它接受连接却从不回答——这正是任何注入渲染器都替代不了的部分:在 `onTimeout: "capture"` 之下回答是一个 200,它的 PNG 解出来正好是请求的尺寸,报告写着 `outcome: "timeout"` 并点名那个卡住的主机;用 `blockHosts` 点名同一个主机,它会在不到十分之一秒内完成、`requests.blocked` 为 1;什么都不做时,504 在它那一行与它的报告里都点出那张图。

## 插件管理

**安装、启用、停用、移除插件,都由上游的插件管理器来做。**桌面组合层让 dsh-base 的 `plugin-manager` Host 行与 dsh-web-app 的侧栏**插件**页保持开启,所以这个页面对 `desktop-shell` profile 的 bundle 的操作,与它在任何基于 profile 的 `dsh web` 上一样;web 应用的 cordis 预设也在同一个服务上挂上 `plugin_manager` 这个 agent 工具。这个页面没有逐包更新的操作,也没有撤回。内置插件是播种进去的、不是装进去的,随应用更新而变。

**安装跑的是安装包自带的 pnpm,经由一个启动脚本。**`scripts/package.ts` 把仓库自己的 `packageManager` 钉住的那个 `pnpm` 版本在每次运行中、任一平台的 electron-builder 开跑之前暂存一次到 `staging/pnpm`,复用 `.cache/npm-pack` 的方式与 Windows 成员相同,并把 `src/pnpm-launcher.ts` 里两个平台的启动脚本暂存到 `staging/pnpm-launchers`;`verifyStaging` 要求两个脚本都在,且 macOS 那个带可执行位。`scripts/after-pack.cjs` 把 pnpm 复制到 `resources/runtime/pnpm`——extraResources 带不了它,因为 pnpm 自己的目录树里有 `node_modules`,而打包器的复制器硬性排除这类目录——并把目标平台的脚本复制为 `resources/runtime/dsh-pnpm` 或 `resources/runtime/dsh-pnpm.cmd`。脚本用 `runtime/node` 运行 `runtime/pnpm/bin/pnpm.mjs`,并把 `runtime/` 放到 `PATH` 最前面,因为 `pnpm.mjs` 以 `#!/usr/bin/env node` 开头而机器上没有 Node,而插件管理器的 `pnpmCommand` 只指一个可执行文件、不带它自己的参数。壳只给服务端子进程设 `DSH_DESKTOP_PNPM=<脚本路径>`,桌面层的 `plugin-manager` 行把它读成 `pnpmCommand: !!js process.env.DSH_DESKTOP_PNPM ?? 'pnpm'`。开发启动什么都不设,用的是 `PATH` 上的 `pnpm`。

**数据搬到哪里,每个 profile 的 pnpm 记录就跟到哪里。**每次 `pnpm add` 与 `pnpm remove` 之前,pnpm 都会拿 `node_modules/.modules.yaml` 里记下的两个值与它此刻要用的值比较,而数据搬迁把 profile 当普通文件复制。第一个是 store。没有 `storeDir` 设置时,pnpm 按卷挑 store:profile 里的文件能硬链接到它的主目录下时,用那里的 store(macOS 上是 `~/Library/pnpm/store`,Windows 上是 `%LOCALAPPDATA%\pnpm\store`),否则用 `<挂载点>/.pnpm-store`;在记着另一个 store 的 `node_modules` 里,它会以 `ERR_PNPM_UNEXPECTED_STORE` 停下。在卷之间搬迁之后——Mac 的内置盘与外置盘之间,或 `C:` 与 `D:` 之间——插件页上的每一次安装、卸载与升级都会失败,直到数据搬回去为止。第二个是虚拟 store。Windows 上的 pnpm 把 profile 的 `node_modules\.pnpm` 记成绝对路径,profile 一换位置就以 `ERR_PNPM_UNEXPECTED_VIRTUAL_STORE` 停下,所以在 Windows 上,每一次搬迁——同一个卷里也一样——都会造成同样的后果。每次启动、服务端启动之前,`src/profile-store.ts` 两样都处理。记下的 `virtualStoreDir` 是绝对路径、以 `node_modules/.pnpm` 结尾、又不是这个 profile 自己的那一个时,改成 `.pnpm`,即 pnpm 相对 `node_modules` 解析的写法,除非 `pnpm-workspace.yaml` 自己指定了虚拟 store;文件按 pnpm 写它的格式写回,pnpm 下一次安装时又会记回绝对路径。`.modules.yaml` 记着 store、设置里却没写 store 的 profile,会在 `pnpm-workspace.yaml` 里加上 `storeDir`:取记下的路径去掉 store 版本那一段(`…/pnpm/store/v11` 记为 `…/pnpm/store`),后面跟注释 `# set by the desktop app from node_modules/.modules.yaml`。这正是 pnpm 在那里本来就在用的 store,所以在 home 搬走之前这项设置什么都不改变;搬到另一个卷之后,pnpm 从那个 store 复制每个新包的文件,而不是建链接。之后的启动里,带这条注释的设置跟着记录走:`.modules.yaml` 记成另一个 store 时改成新的,什么都不记 store 时(比如 `node_modules` 被删掉之后)删掉。不带这条注释的 store 设置永远不改,与记下的 store 不一致的,每次启动都会以 `[desktop] pnpm store:` 记一行日志。设置文件由 `yaml` 包解析后重新写出,所以其中的注释与其他设置都会保留,缩进与换行符则按这个包的默认写法。插件管理器的构建批准与 pnpm 自己写入的 `allowBuilds` 条目只改这个文件里的其他键,这项设置连同它的注释会留下。让 pnpm 用回记下的 store 的另外两种做法没有采用:在服务端子进程的环境里设 store,会传到 agent 在用户自己项目里运行的每一个 pnpm,因为服务端会把环境传给它启动的进程,而且只能写一个 store,两个 profile 记着的却可以不同;搬迁之后把每个 profile 重新链接到新卷的 store,要把每个包重新下载一遍,离线时会失败,来源已经不在的 git 或 tarball 插件也会失败。

**上游还有九个组合包出厂关闭，由人在插件页打开。**它们是上游 `OPTIONAL_BUNDLES` 里其余的几个（`packages/util/official-bundles/src/bundles.ts`）：载荷带着每一个，没有任何 bundle 选中它们。插件页的「更多」列表列出全部九个；「实验性插件」一组从一开始就列出智能体团队与语音输入，其余的打开之后才列进来。按卡片上的标题，打开后分别加上：

- **智能体团队**（`@deepseek-ai/dsh-experimental-agent-team-profile`）：关掉 dsh-base 的 `tool-subagent`、`tool-subagent-fork`、`tool-subagent-control` 与 `tool-subagent-list-agents` 四行，换上团队服务（最多 8 名成员、256 个任务）、团队工具（`spawn_teammate`、`send_message`、`team_task_create` 等）以及成员列表和共享任务看板。
- **语音输入**（`@deepseek-ai/dsh-experimental-voice-input-bundle`）：见下文「语音输入」一节。
- **Git 工作树**（`@deepseek-ai/dsh-experimental-tool-worktree`）：`create_worktree` 工具，从本地提交、分支或标签创建 Git 分支与工作树，并把会话的工作目录切进去。
- **思考过程机器翻译**（`@deepseek-ai/dsh-experimental-cot-translation-bundle`）：展开一段思考内容就会翻译它，原文发给组合包卡片上所选的服务，默认是 Bing（`edge.microsoft.com`），也可选 Google（`translate.googleapis.com`）。DeepSeek 账号或官方 API 供应商存有凭据、且模型目录里有 `deepseek-flash` 时，卡片还会列出按次付费的 DeepSeek Flash 路由（`packages/experimental/translator/src/index.ts`、`src/deepseek.ts`）。卡片上写明了思考内容会发给所选服务。
- **持久终端**（`@deepseek-ai/dsh-experimental-terminal-bundle`）：一个 bash 终端（Windows 上是 PowerShell）以及 `terminal_open`、`terminal_send`、`terminal_read`、`terminal_signal`、`terminal_close`、`terminal_list` 工具，让 shell 进程在多次工具调用之间保持运行。
- **随对话更新的标题**（`@deepseek-ai/dsh-experimental-session-titles-bundle`）：关掉 dsh-base 按第一条提示起标题的 `session-title-llm` 行，换成每收到一条用户提示就请模型重拟标题的提供方；每次重拟都在会话当前主请求的路由上多发一次请求。
- **DSH 徽章技能**（`@deepseek-ai/dsh-experimental-badge-skill-bundle`）：`dsh-badge` 技能，按它的说明，智能体会给文档、PR 等产出加上「powered by dsh」徽章。
- **Ralph 循环**（`@deepseek-ai/dsh-experimental-ralph-bundle`）：一个工作流引擎和 `ralph` 工具，系统提示词规定只有人明确要求 Ralph 循环时才用它；每一轮在同一目标上起一个新的智能体，最多 64 轮。
- **自定义插件市场**（`@deepseek-ai/dsh-experimental-plugin-market-bundle`）：插件页上的「发现」标签页，从插件市场索引列出并安装组合包。它只请求你在「索引源」里添加的索引 URL，这份列表起初为空（`packages/boot/plugin-market/src/index.ts` 里 `indexes` 默认是 `[]`）；从这里安装与其他安装一样经过插件管理器。

**有两个官方组合包只在你打开时才安装。**上游 `ON_DEMAND_BUNDLES`（`packages/util/official-bundles/src/bundles.ts`）里的 **Codex 子智能体**（`@deepseek-ai/dsh-subagent-codex`）与 **Claude Code 子智能体**（`@deepseek-ai/dsh-subagent-claude-code`）排在「更多」列表末尾，标着「未安装」，载荷不带它们。打开其中一个，就开始从插件页安装所用的 npm 源安装这个包与当前 DSH 相同的版本，与其他安装一样；装好后它用 Codex 或 Claude Code 自己的登录与设置委派单个任务。

**上游的 auto-review、开发者检查器、会话搜索、原生 Office 帧转发预览与会话自动恢复都装不上。**载荷用一个占位包顶替 `@deepseek-ai/dsh-experimental-auto-review`、`@deepseek-ai/dsh-experimental-inspector-profile`、`@deepseek-ai/dsh-experimental-session-search`、`@deepseek-ai/dsh-office-frame-forwarding-bundle` 与 `@deepseek-ai/dsh-session-auto-resume`：只有一个 `package.json`，写着包名和版本 `0.0.0-withheld`，没有 `dsh` 字段、入口或依赖（`src/profile-seed.ts` 的 `PLACEHOLDER_BUNDLES`）。上游的 Auto 会和权限网关审同一批调用，两者读同一对旋钮；检查器是开发者工具；原生 Office 帧转发预览依赖上游桌面端的 `@deepseek-ai/dsh-shared-texture` 共享纹理渲染器，本壳不带它；上游的会话自动恢复与 `@haoran/dsh-crash-resume` 重复。会话搜索的工具已经在了：它的层插入 `optional-tool-session-query`，挂载的 `@deepseek-ai/dsh-tool-session-query` 正是桌面层自己的 `tool-session-query` 行已经挂载的包（见上文「内置插件」）；两行注册同样五个工具名，所以打开这个组合包后，后挂载的那一行以 `tool "session_search" is already registered` 失败。它的两个依赖 `@deepseek-ai/dsh-session-query-sqlite` 与 `@deepseek-ai/dsh-tool-session-query` 仍在载荷里，因为 dsh-base 的 `session-query-sqlite` 行与桌面层的 `tool-session-query` 行挂载它们。插件管理器与 Loader 解析组合包名时先找安装目录再找 profile，所以每次查找都落到占位包上：插件页五个包都不列，经 `plugin_manager` 工具或远程 API 按名字启用会因为它没声明组合包而被拒绝，装进 profile 的副本永远不会被加载。插件页的添加插件对话框会以「已安装」拒绝这五个名字，因为 `@deepseek-ai/dsh` 把五者都列为依赖。从载荷自己的安装目录运行的 `dsh plugin --profile desktop-shell add` 只把它装成普通依赖、不选中任何东西；别的安装目录里、共用 `DSH_HOME` 的 `dsh` CLI 会解析到真包并选中它，下次启动撤掉这个选中。只有检查器组合包依赖的两个插件 `@deepseek-ai/dsh-experimental-inspector` 与 `@deepseek-ai/dsh-experimental-session-inspector`，以及只有帧转发组合包依赖的两个插件 `@deepseek-ai/dsh-frame-forwarding` 与 `@deepseek-ai/dsh-client-ui-office-frame-forwarding`，直接不带，没有占位包。每次启动都把这五个组合包名从 profile 的 `dsh.profile.bundles` 里删掉，`web` profile 同步也不会把它们迁移过来。

**每次启动都把 0.1.0-rc.34 到 rc.37 写下的 `auto-review` 行删掉。**那些构建在 `$DSH_HOME/profiles/desktop-shell/cordis.patch.yml` 里保留下面这一行,上方有四行注释,让注册表提供的 auto-review 组合时保持关闭:

```yaml
- id: auto-review
  disabled: true
```

有了占位包,没有哪一层会插入这个条目,这一行只会让 `dsh --profile desktop-shell --dump-config` 打印 `patch: entry "auto-review" not found`。启动时把这一行连同它的注释块和上方那一个空行一起删掉;删完不剩别的条目时在原处写回 `[]`,所以只装着这一行的层会变回空模板。插件页修改别的行时会重写整个文件,但这一行的文字原样保留,所以修改之后照样能认出来。写着别的内容的 `auto-review` 行——插件页的启用会在这一行上写 `disabled: false`,用户也可能在它下面加了键——原样保留,每次启动日志里记一行;它不指向任何条目,所以改成 `disabled: false` 已经打不开上游的 Auto。

**每次 `plugin_manager` 调用都交给人。**一次调用就能装上在工作区沙箱之外运行的代码,或者停用某一行——包括权限网关自己那一行。所以桌面层的 `llm-permission-gateway` 行把 `plugin_manager` 加进网关的 `alwaysAsk`,与它重述的网关自带的 `browser_auth` 并列。在「自动审查」与两个有围墙的档位下,网关在任何审查模型看到这次调用之前先问你,附一句说明它能改动什么的话。在「完全权限」下,什么都不问。

## 语音输入

**语音输入出厂关闭,与上游的出厂状态一致。**`@deepseek-ai/dsh-experimental-voice-input-bundle` 是上游 `OPTIONAL_BUNDLES` 之一:载荷带着它,没有任何 bundle 选中它,上游的**插件**页把它列出来,由人打开。它的层加上语音转文字服务、本地 SenseVoice 识别器、HTTP API,以及输入框里的麦克风按钮。打开它不会下载任何东西。

**识别模型在人要求时才下载,不随包。**模型还没准备好时点麦克风,会弹出提示把人带到语音输入的插件详情,那里的**下载并准备**按钮下载 INT8 SenseVoice 模型(约 239 MB)、它的 `tokens.txt`(约 0.3 MB)和 Silero VAD 模型(约 1.8 MB),每个都钉在一个固定版本上,并核对 sha256。来源是 `huggingface.co` 与 `hf-mirror.com`:默认情况下识别器向两者各发一个 `HEAD` 请求,先试先应答的那个,失败再换另一个;在卡片上选定的来源则只用它一个。文件落在 `$DSH_HOME/speech-to-text/sensevoice/models/` 下。两个来源都连不上的机器用不了语音输入。

**每份载荷带着自己平台的识别运行时。**识别在服务端用随包 Node 运行时启动的 worker 里进行,它加载 `sherpa-onnx-node` 和旁边的平台成员:macOS 载荷里是 `sherpa-onnx-darwin-arm64`(约 34 MB,含 `libonnxruntime.dylib`),Windows 载荷里是 `sherpa-onnx-win-x64`(约 23 MB)。成员是按相对路径加载的,可达性遍历看不见,所以 `scripts/bundle-closure.ts` 的 `NATIVE` 点了两个平台的名字,`scripts/platform-dir-rules.ts` 的顶层规则只留目标平台自己的那个。macOS 上这些库凭 `disable-library-validation` entitlement 加载,与 sharp、koffi 一样。

**麦克风由应用窗口录音,而且只有窗口里嵌入服务端提供的页面能打开它。**页面通过 `getUserMedia` 录音。`src/microphone-permissions.ts` 在应用窗口的 session 上回答 `media` 请求:只允许应用窗口里嵌入服务端页面的主 frame、只限音频,其他 frame 与来源一律拒绝;其余权限保持 Electron 的默认。macOS 上一个被允许的请求会先问系统,系统弹窗显示 `electron-builder.yml` 里的 `NSMicrophoneUsageDescription` 那句话;签名后的应用带着 `com.apple.security.device.audio-input` entitlement,没有它,hardened runtime 会不问就拒绝麦克风。Windows 不需要声明;系统隐私设置里允许桌面应用使用麦克风的开关要开着。

## 更新服务

**更新通道归壳所有,而设置窗口是嵌入服务端画的**,所以用户能看见更新、并对它动手的那一处,落在一条本机监听的另一侧。这是渲染服务之外的第二个,打开的方式与传递的方式完全一样:在 `127.0.0.1` 与一个临时端口上的 HTTP 监听、一个 32 字节的 token,两者都只放进服务端那一个子进程的环境——`DSH_DESKTOP_UPDATE_ENDPOINT` 与 `DSH_DESKTOP_UPDATE_TOKEN`,绝不放进壳自己的 `process.env`。两个都读不到的 harness 会报告该能力不可用,并且根本不放出更新入口,这正是服务器上所有 `dsh web` 的做法。两个服务分开,是因为它们借出的权力不同,而这一个借出的更重:`/install` 会替换掉整个应用。

四条路由:一条 `GET /state` 与三条 `POST`,都不读请求体,四条都带 `authorization: Bearer <token>`。

| 路由 | 回答 |
|---|---|
| `GET /state` | `200 application/json` —— 下面那份快照 |
| `POST /check` | `202 application/json` —— `{ "ok": true }`;检查在后台跑,查到什么就下什么,进展由 `GET /state` 报告 |
| `POST /download` | `202 application/json` —— `{ "ok": true }`;已查到那个版本的传输被开始或重启,一个版本都不知道时先跑一次检查,进展由 `GET /state` 报告 |
| `POST /install` | `202 application/json` —— `{ "ok": true }` 仅表示请求已接受；原生确认排在下一个 tick，在任何 teardown 之前。phase 不是 `ready` 时答 `409` |
| 其它任何路径或方法 | `404`,而且这一判定在看 token 之前就做完,所以一个没有凭据的调用方对这里提供什么一无所知 |
| 缺少或写错 token | `401` |

快照是一个 JSON 对象。`phase` 与 `currentVersion` 总在;其余每个字段在不适用时**直接省略,而不是发一个 null**,于是读的人靠「在不在」就能把「没有值」和「值是 0」分开。

| 字段 | 类型 | 何时 |
|---|---|---|
| `phase` | `"idle" \| "checking" \| "downloading" \| "ready" \| "failed"` | 总在 |
| `currentVersion` | string | 总在 —— 正在运行的构建 |
| `latestVersion` | string | 某次检查看到了比运行版本更新的版本时 |
| `releaseNotes` | string | 清单为 `latestVersion` 带了发布说明时 |
| `percent` | number,0–100 | 仅 `downloading` |
| `transferredBytes` | number | 仅 `downloading` |
| `totalBytes` | number | 仅 `downloading`,且传输已经知道产物大小之后 |
| `reason` | string | 仅 `failed` —— 一行壳自己措辞的诊断,不是本地化文案 |
| `checkedAt` | string | 上一次跑完的检查的 ISO 8601 时间戳 |

**值得显眼呈现的只有 `ready` 一个 phase。**它是唯一那种「更新已下载、已对着清单的 sha512 校验通过、经原生确认即可安装」的状态;`downloading` 同时带上 `percent` 与两个字节数,是给主动点进设置去看的人用的,它不该出现在侧栏或角标上。`ready` 还会熬过此后的每一次检查,所以定时检查不会把一个已经就绪的更新从屏幕上收回去。`failed` 覆盖两种情形,由 `reason` 分辨:一种是被网络打败的检查或传输,下一次检查会从头再来;另一种是这个构建根本装不上更新——从源码启动的实例,或者原地安装路径已经失败的 macOS 构建——本次运行里没有任何东西能改变它。壳发出的 phase 就是这五个;一个还需要「这套部署根本没有更新通道」这一状态的读方,自己拥有那个值,因为壳只为它确实有的通道作答。

**`POST /install` 先接受请求，再询问是否同意。**`{ "ok": true }` 先写出，壳的[原生安装确认](#installation)排在下一个 tick。`202` 既不证明用户同意，也不证明安装已经开始或成功。路由在 `ready` 之外拒绝请求；取消会让应用及其工作继续运行。响应先于 teardown，避免调用方把服务端之后的关闭误判为 HTTP 请求失败。

**`/install` 的 token，服务端里跑的每个插件都够得着。**它注入的是服务端子进程的环境，所以那个进程里的任何代码，包括第三方插件，都能请求安装。token 不能绕过原生确认。请求只能安装更新源中已冻结、已验证的候选，不能指定其他包；Windows 会[在 teardown 前重新校验暂存文件](#installation)，macOS 仍要求满足运行中 bundle 的 designated requirement。所以审计第三方插件时，要一并看它有没有读 `DSH_DESKTOP_UPDATE_TOKEN`。

## Office 引擎服务

**载荷里不带 LibreOffice 引擎；用户要的时候，壳去下载随包 kit 声明的那一个。**`@deepseek-ai/dsh-office-kit` 通过 `@deepseek-ai/libreoffice-kit` 提供 Office 渲染与转换，包括右侧边栏文档标签页里的 Word 和 PowerPoint 预览。`platformDirRules` 从两个载荷中剔除全部 kit 引擎。0.2.4 版本的 `@deepseek-ai/libreoffice-kit-darwin-arm64` 压缩下载大小为 69,762,616 字节，解压后为 161,395,852 字节；`@deepseek-ai/libreoffice-kit-win32-x64` 压缩后为 74,335,961 字节，解压后为 199,006,100 字节。确认框将压缩大小四舍五入为整 MiB，分别显示 67 MiB 和 71 MiB。

`@deepseek-ai/dsh-office-kit` 在工作区和部署的服务端闭包中都将 `@deepseek-ai/libreoffice-kit` 固定为精确版本 0.2.4。`src/office-engine.ts` 经 `@deepseek-ai/dsh` → `@deepseek-ai/dsh-web-app` → `@deepseek-ai/dsh-office-kit` → `@deepseek-ai/libreoffice-kit`，从 kit 的 `optionalDependencies` 读取引擎包名与精确版本。两个桌面引擎都固定为 0.2.4。`ENGINE_DOWNLOADS` 只登记这两个 0.2.4 压缩包，记录其压缩大小及 registry 的 `dist.integrity` sha512 值。更早的引擎仅按目录保留或删除，无需下载表项。

**未登记的引擎版本不提供下载。**`/state` 读作 `unsupported`，日志点名未登记的版本。工作区 kit 声明未登记的引擎时，测试会拒绝。在 `verifyStaging` 之后，`scripts/office-engine-gate.ts` 的打包检查要求暂存 kit 为 `darwin-arm64` 与 `win32-x64` 声明 `DESKTOP_ENGINE_HOSTS` 中精确的 0.2.4 版本，并在 `ENGINE_DOWNLOADS` 中有对应表项。版本不同或未登记时，检查会拒绝，报告声明版本、预期版本及缺失的 `<package>@<version>` 表项。kit 解析到暂存树之外时也会被拒绝。

**引擎放在哪。** 数据目录下的 `engines/office/`,每个版本一个目录。数据目录眼下是 `$DSH_HOME`(默认 `~/.dsh`);由 `main.ts` 把它交给 `officeEngineRoot`,而不是模块自己去读,所以数据目录搬走时引擎跟着走。`office-kit` 提供以 kit 自身入口为解析起点的 `resolveEnginePackage` 回调,所以壳从启动起就把 `<root>/<version>/node_modules` 放在服务端子进程 `NODE_PATH` 的第一位,不管引擎装没装。Node 只在启动时读一次 `NODE_PATH`,只缓存解析成功的结果,`office-kit` 又会丢掉创建失败的转换器,所以下载完之后的第一次转换就能找到引擎,不用重启。同一个路径也放进 `DSH_DESKTOP_OFFICE_ENGINE_MODULES`;`@haoran/dsh-office-preview-notice` 的宿主那一半在 apply 时把这一项从 `process.env.NODE_PATH` 里删掉,于是服务端启动的进程不再继承它,服务端自己照样经它解析。每次启动、在服务端起来之前,壳删掉 root 下除 kit 声明的那个版本(不论是否已登记)以外的每个版本目录,以及中断的下载留下的每个暂存目录,这次启动不提供引擎时也照删。声明的版本还没装好时,另一个装着所声明包的完整引擎(版本、`prebuilds.json` 和可运行的可执行文件都在)的版本目录也留下,取版本最高的那个,因为只有用户确认过的下载、或从它升级而来的安装,才会放下这样的目录。kit 没给本机声明精确版本或读不出来时,一个版本也不留。root 下别的东西一概不碰。

**它怎么来。** 壳在 root 里新建的暂存目录中运行随包的 pnpm:`runtime/node runtime/pnpm/bin/pnpm.mjs add <engine>@<version> --ignore-workspace --ignore-scripts --reporter=ndjson --config.node-linker=hoisted --store-dir=<staging>/.pnpm-store`,`runtime/` 放在 `PATH` 最前;开发启动用 `PATH` 上的 `pnpm`。它用随包的 Node 直接跑 `pnpm.mjs`,不经过 `dsh-pnpm.cmd`——Windows 上 Node 不借 shell 就起不了 `.cmd`——所以取消停下的就是 pnpm 本身。pnpm 按 registry 元数据列出的完整性值校验压缩包、按 `os` 与 `cpu` 过滤、保留 kit 要检查的可执行位,并且读用户自己的 `.npmrc`,那里配的镜像或代理照样生效;`--config.lockfile=true` 让那份文件关不掉锁文件。下载从不经过 Electron 的 session,否则 macOS 会给它写下的每个文件打上隔离属性。之后壳拿这次运行的 `pnpm-lock.yaml` 给引擎记下的完整性值,去比 `ENGINE_DOWNLOADS` 固定的那个;记录缺失或不一致就拒绝安装并删掉暂存目录,所以元数据指向别的压缩包时装不进来。壳再核对引擎的版本、它的 `prebuilds.json`,以及这份清单点名的可执行文件(必须是文件,Windows 以外还要有执行位),删掉这次运行自己的包仓库,让引擎在盘上只有一份,再把暂存目录改名到位。改名不跨卷,所以版本目录要么不存在,要么装着完整的引擎;被实时扫描占着的改名(`EPERM`、`EBUSY`、`EACCES`)每隔 500 毫秒重试,共九次,约 4.5 秒。进度来自 pnpm 的 `pnpm:fetching-progress` 记录。一次下载最多跑 30 分钟。

**kit 声明了另一个引擎版本时,壳不再询问就升级引擎。** kit 只接受与它自己精确相同版本的引擎,所以 kit 声明了新版本的构建用不了盘上已有的引擎。启动时留下了一个更早的完整引擎、且声明的版本已登记时,服务在服务端起来之前就读作 `installing`、0 字节,因为 `@haoran/dsh-office-preview-notice` 只在页面加载时读一次状态,之后只在 `confirming` 或 `installing` 时才重读。下载等服务端就绪、启动闸门放行、并且正在进行的数据迁移旧副本清理结束之后才开始,因为下载写在数据目录下;所以因强制更新被拦住的启动什么都不下载,引擎服务没能启动的启动也不下载,因为那时用户既看不到进度也取消不了;它走同一套安装与完整性校验,不弹确认框,`dsh-server.log` 里记一行 `upgrading from <version>`。恢复后的服务如遇服务端启动失败，会保留待处理的引擎升级；服务端重试成功且旧副本清理完成后，升级才开始。新引擎到位后删掉更早的那个。升级失败时读作 `failed` 并保留它,下次启动再试一次,提示里的重试会先询问;退出时也保留它。更早的引擎还在盘上时,取消任何一次下载(升级自己的那次或那次重试)以及在重试的确认框里拒绝,都是用户拒绝这次升级:更早的引擎在应答返回之前就删掉,所以紧接着退出也丢不了这次拒绝,下一次下载先询问。声明的版本没登记的启动保留更早的引擎,什么都不下载([Agent Note](../../.agents/notes/implemented/bug-fix/2026-10-03-desktop-office-engine-upgrade-without-asking.zh.md))。

**这条本机服务是渲染服务、更新服务之外的第三个监听**,打开与传递的方式一样,token 是它自己的:`DSH_DESKTOP_OFFICE_ENGINE_ENDPOINT` 与 `DSH_DESKTOP_OFFICE_ENGINE_TOKEN` 只进服务端那一个子进程的环境。没有哪条路由读请求体。

| 路由 | 回答 |
|---|---|
| `GET /state` | `200 application/json` —— 下面那份快照 |
| `POST /install` | `202 application/json` —— 快照,此时是 `confirming`。一个挂在主窗口上的原生确认框弹出来,只有点了它的 **下载** 才开始下载;默认按钮是 **取消**,按 Esc 也是取消。`409` 的 `code` 是 `unsupported`、`installed`、`confirming`、`installing` 或 `declined-recently`——用户取消后 30 秒内(`DECLINE_COOLDOWN_MS`)直接这样答,不再弹框 |
| `POST /cancel` | `202 application/json` —— 快照;pnpm 被停下,暂存目录被删掉。取消升级时还会删掉更早的引擎,下载还没开始的升级立刻读作 `absent`。没有下载在跑时答 `409`,`code` 为 `not-running` |
| 其它任何路径或方法 | `404`,在看 token 之前就判定 |
| 缺少或写错 token | `401` |

`409` 的响应体是 `application/json` 的 `{ code, message }`:调用方按 `code` 分支,`message` 是给日志看的一句话。快照总带 `phase`,`version`、`downloadBytes`、`transferredBytes`、`totalBytes` 与 `reason` 在适用时才带。`phase` 是 `unsupported`(kit 没给这台主机构建原生引擎、一个都没声明,或声明的版本还没登记;`reason` 说是哪种)、`absent`、`confirming`、`installing`、`installed`(每次请求都从盘上读;可执行文件没了或不可执行的引擎读作 `absent`)或 `failed`(`reason` 是壳自己的话;可以再要一次下载)。取消的下载读作 `absent`。调用方什么都不指定:包和版本都是 kit 的,所以任何请求都装不了别的东西;没有确认什么都装不了,唯一的例外是升级,而它要求盘上有一份由确认过的下载、或从它升级而来的安装留下的完整引擎。退出会中止正在跑的下载,它留下的暂存目录由下一次启动删掉。

## 数据位置服务

**搬数据的入口在设置窗口，搬本身由壳来做**，中间是第四个本机监听，打开和传递的方式与更新服务相同：`DSH_DESKTOP_DATA_ENDPOINT` 与 `DSH_DESKTOP_DATA_TOKEN` 只进服务端子进程的环境，token 是它自己的（`src/data-location-service.ts`）。两个都读不到的 harness 不显示搬迁入口。回答只带种类和路径，不带句子，由设置窗口组织文字。

| 路由 | 回答 |
|---|---|
| `GET /state` | `200` —— 正在用的数据目录、盘上是否记着一次搬迁、搬完后的旧数据此刻是否正在删（`cleanupRunning`）或在等下次启动、`/retry-cleanup` 再删（`cleanupWaiting`）——两者只在日志处于清理阶段时可能为真，其他阶段（包括已请求、尚未开始的搬迁）都为 false、上一次搬迁的结果（`lastResult`，搬迁失败的原因在 `failure` 里；回滚没能把终端设置改回去时，`terminalNotRestored` 写着终端可能还在用的新位置）、上一次已接受的搬迁请求为什么又被撤回、写终端设置的结果（`terminal`：这次启动自己写过时是这次的结果；否则在检查某次搬迁的切换或接着做它的清理的启动上，以及那次搬迁在检查没通过、但用户选择保留的新位置上完成后的第一次启动上，是那次搬迁写入的结果），以及——搬完后删旧数据连续三次都有删不掉的文件时——`cleanup: { leftoverBytes }` |
| `POST /choose` | `200` —— 应用窗口上原生文件夹选择框选中的 `{ "path": … }`，取消时是 `{}`；已经有一个选择框开着时回 `409` —— `{ "reason": "choosing" }` |
| `POST /preflight` | `200` —— 对 `{ "target", "workspaces" }` 的检查结论，列出每一条拒绝原因；不写任何东西 |
| `POST /start` | `202` —— 重新检查通过并写好日志后回 `{ "ok": true }`；`409` —— 没有开始的原因，另一个 `/start` 还在检查时是 `{ "kind": "in-progress" }`。回答之后停掉服务端和它启动的所有进程，在搬迁窗口里搬；到那时才出现的拒绝（服务端的进程没能确认停下）由下一次 `/state` 的 `lastRefusal` 报出 |
| `POST /retry-cleanup` | 已完成搬迁的清理重新执行一次时回 `202`；否则回 `409` —— `{ "reason" }`：`none-waiting`（没有等着清理的搬迁）、`running`（已经有一次清理在跑，启动时自己的或之前的重试）、`no-window`（应用窗口没开着） |
| 其它任何路径或方法 | `404`，在看 token 之前判定 |
| 缺少或写错 token | `401` |

请求体超过 256 KB 回 `413`，不是 `{ "target": string, "workspaces": string[] }` 回 `400`。工作区文件夹是数据不能去的地方，它们的个数是健康检查的基准。系统的临时文件夹同样拒绝（`inside-temp`）：进程自己的临时文件夹，macOS 上的 `/tmp`、`/private/tmp`、`/private/var/folders`，Windows 上的 `%TEMP%`、`%TMP%`，都按真实路径比较。

**搬迁失败的原因以种类给出。**`lastResult.failure` 是 `{ "kind", "also"? }`，出现在每个 `failed` 结果上，也出现在这样的 `moved` 结果上：用户选了保留新位置，而新位置没有通过检查。`kind` 是 `source-changed`（数据文件夹已不在原处，或丢了身份标记）、`target-occupied`（新位置上是别的东西，不是这次搬迁的副本）、`copy-mismatch`、`copy-gone`、`no-space`、`no-permission`、`lock-lost`（搬迁丢了锁，用户放弃了它或把它撤回）、在新位置首次启动的失败之一（`not-started`、`unreadable`、`fewer-sessions`、`plugin-quarantined`、`workspaces-differ`），或 `other`；`also` 列出同一次健康检查发现的其余问题。还没有任何失败、用户就选择撤回的搬迁，按挡住搬迁的原因取上面的种类，都不合适时是 `other`。`detail` 仍是给日志看的英文。旧版本写的结果没有 `failure`，这一版不认识的种类读作 `other`。

**每样同时只有一个。**一个 `/start` 还在检查时，第二个回 `in-progress`，所以两个请求不会都通过日志检查、抢同一把锁；拿到锁之后再查一次日志，开始失败时只在锁的内容仍与这次写入的完全一样时才删掉它。已完成搬迁的清理同时只跑一个，启动时自己的清理和重试共用一个位置；文件夹选择框同时也只开一个。

**数据服务的 token，服务端里跑的每个插件都够得着**，和更新服务的 token 一样：服务端进程里的任何代码，包括第三方插件，都能读到 `DSH_DESKTOP_DATA_TOKEN` 并调这些路由。这不会让插件得到它原本没有的东西。它以同一个用户运行，数据目录里的全部内容本来就对它敞开；这些路由只会把这份数据搬到一个壳像检查用户自己所选位置那样检查过的文件夹，除了搬迁自己的清理之外从不删除它，而且每次搬迁都会停掉服务端并显示搬运进度窗口，不可能悄悄发生。调用方能造成的，是一次用户没有要求、目标又通过了全部检查的搬迁。所以审计第三方插件时，要一并看它有没有读 `DSH_DESKTOP_DATA_TOKEN`。

## 数据放在哪里

**Harness 主目录在搬走之前是 `~/.dsh`,搬走之后由一个指针指明。**应用用户数据目录里的 `data-location.json` 记下数据目录、它的身份,以及应用上一次看到的 `DSH_HOME` 值;数据目录里的 `.dsh-data-id` 存着同一个身份,两边一致才认定这个目录就是数据。`src/data-location-boot.ts` 在启动页上、任何启动步骤读主目录之前把它定下来,并以 `DSH_HOME` 导出,服务端子进程继承这个值。没有指针时什么都不变:应用自身环境里有 `DSH_HOME` 就用它,否则用 `~/.dsh`,唯一的写入是给主目录补一个身份标记;全新安装时,主目录由同一次启动稍后的配置播种创建,标记在那之后补上,所以第一次启动就能发起搬迁。数据的搬迁见下文。数据搬迁留下的文件夹一律不当主目录用，不管是指针、`DSH_HOME`、`~/.dsh` 还是用户选的文件夹指向它：带 `.dsh-move-state` 或 `.dsh-data-retired` 的文件夹，以及用户数据目录下 `data-move/abandoned-copies.json` 里记下的文件夹（按真实路径比较，macOS 和 Windows 上不分大小写），或带着同一份数据的身份、`.dsh-data-generation` 里的编号比正在用的数据小的文件夹——每次搬迁都给切换过去的文件夹编一个更大的号，每次回滚反过来，并把这个号写进它放回的指针，所以一块盘换了名字接回来，留在上面的副本仍会被拒绝。只因编号被拒的文件夹，提示说它可能是你数据的一份旧副本，而不说它是搬运时留下的。被拒页面对只因记录或编号被拒的文件夹提供「这就是我要用的数据，改用它」（只因编号被拒时，确认框会提醒：更新的那一份以后不再使用，它里面最近的对话会看不到，但不会被删除）：确认后给它编一个比所有副本都大的号，并删掉它的记录。这份记录读不出来时，启动页给出它的路径，提供「在访达中显示」（Windows 上是「在资源管理器中显示」）、「移开这个文件并继续」和「退出」，不会自行启动；移开要先确认，确认后把它改名为同一目录下的 `abandoned-copies.corrupt-<时间>.json` 再继续，此后留下的副本只能靠编号认出，大多数仍会被拒绝，但不保证全部。

**数据搬迁在自己的窗口里、在 worker 线程上进行，结束时重启应用。**用户数据目录下的 `data-move/journal.json` 记着一次搬迁；每次启动都在确定数据位置之前先读它（`src/move-boot.ts`），阶段不是「已切换」或「清理」时服务端不启动：搬迁窗口（`src/move-window.ts`，与启动页一样是静态页面）接着搬，结束后重启应用，重启前把 `DSH_HOME` 和壳自己的导出标记都设成搬迁的去向——切换之后是新位置，取消或回滚之后是原位置——因为 `app.relaunch()` 会把当前进程的环境传下去。已经发起、还没开始复制的搬迁在启动时撤回而不是接着搬，因为崩溃前服务端启动的进程可能还在写这份数据；之后服务端照常启动，并提示这次搬迁没有开始。整个执行器（复制、校验、改名、标记、删除）都在 worker 线程上跑（`src/move/executor.ts`），只有终端同步与还原在主进程执行。终端同步把结果连同这次搬迁的标识记在用户数据目录下的 `terminal-sync.json` 里。确定的数据位置正是记录里那个位置的启动，把它作为 `/state` 的 `terminal` 报出：检查这次搬迁的切换或接着做它的清理的启动报出后留着记录；盘上没有搬迁、而这次搬迁在一个检查没通过但用户选择保留的新位置上完成时，报出后删掉记录，因为做检查的那次启动显示完说明页就退出了。确定数据位置时自己写过终端的启动改报自己的结果，它和其他启动都把记录删掉、不报。两分钟里没有任何文件操作就算卡住，放弃这次运行，日志留给下次启动。搬迁因出错停下时，退出前有一页说明是磁盘满了、修改被拒绝还是别的错误，以及接下来怎么做；错误的英文原文只写进 `dsh-server.log`。窗口里的按钮是窗口拦下、从不加载的 `dsh-move://` 链接：副本还不完整时有「取消搬运」（关窗或退出也一样）；搬运停在一半时只给当前可选的选项，在过期页面上点的选项会让页面重画。切换之后服务端在新位置启动，界面显示之前先做健康检查（会话目录不少于搬迁前、没有新被隔离的插件）；检查不通过、服务端在那里起不来（到打出 URL 行为止；播种、设置迁移和模型目录迁移自己记下失败后继续，所以只有服务端随后起不来时才算）、会话目录读不出来，都会停掉服务端和它启动的、还找得到的进程，记下失败（回滚等它们停下之后才取新位置的指纹），在搬迁窗口里回滚，下次启动就回到原位置。搬运停在一半时选择了保留新位置的，这样的失败不回滚：搬迁在新位置上完成，原来的数据在另一块磁盘上时，改名为原位置旁边一个看得见的文件夹保留下来，应用退出前有一页用平常的话说明哪里没通过、写明这个文件夹；下次启动仍从新位置开始。检查通过后，界面显示出来再在后台删掉旧的那份。回滚按开始时记下的快照还原终端设置（`src/terminal-restore.ts`）：块外没人改过的 shell 配置文件整份写回，改过就只还原那一块，搬迁时新建的配置文件连同备份一起删掉，Windows 用户变量按原来的注册表类型写回。改回失败时，回滚不等它照样完成：它再读一次这个设置，终端此时读到的值若与搬迁前不同，指针就指向原位置，并把这个值记为已经见过的 `DSH_HOME`，所以之后继承这个设置的启动（Windows 上是从开始菜单启动的应用继承的用户变量，macOS 上是登录 shell 读到的值）仍留在原位置；读不出这个设置时，按它指着新位置处理。结果在 `terminalNotRestored` 里写明新位置：不经应用、直接在终端里启动的 DSH 可能还在用它。数据目录里的 `.dsh-move.lock` 记着正在搬这份数据的安装、它的进程和进程启动时间，以及每 30 秒刷新一次的心跳；只要这个文件在，共用同一份数据的另一个安装就不在这份数据上启动，不管那个进程还在跑还是已经停在半路（本机上找不到的进程——比如另一台电脑通过共享盘在搬——要等心跳过了两分钟才算已停下，所以本机上已停下的进程也可能要两分钟后才显示为已停下），页面会请用户先打开正在搬这份数据的那个安装。那个进程已经停下时，页面还会显示锁文件，并提供放弃那个安装的搬迁：确认之后只删掉锁文件，而且只在它仍是页面显示的那个锁时才删；数据一点不动，应用随后重新启动。搬迁在发起之后的每一步之前都核对原数据里的锁仍是自己的（本安装的、由当前进程或日志记录的进程写下）；锁不见了或换了主人，搬迁就停在原处，不藏起也不删除任何东西。页面会说明是锁读不出、锁不见了或归了别的安装，还是被这个安装的另一个窗口拿着，并提供重试；原数据还没动过时另外提供放弃这次搬迁：只删掉新位置上的那一份，然后照常打开原来位置的数据；开始藏起原数据之后另外提供撤回这次搬迁，也就是走一遍回滚。本安装先前运行留下的锁（包括一次中途被关掉的重启留下的）都算这次搬迁的，除非写下它的进程还在运行。撤销搬迁（取消、放弃、回滚）不做这项核对，因为它只删除这次搬迁自己的副本或把原数据放回原处；健康检查通过时交还新位置上的锁。设置页发起的搬迁接手数据之前，服务端和它启动的所有进程（在服务端运行时找出，之后按进程号和启动时间核对）都必须已经停下；否则在复制任何东西之前撤回这次搬迁，并重新启动服务端：壳持有监听套接字时用它，没有时原来的端口空闲就仍用它。Office 引擎服务在停服务端之前先关掉，正在进行的引擎下载随之停止。日志读不出来时应用不启动，页面给出文件位置。

**搬迁复制数据目录里的全部内容，只留下服务端在首次用到时会自己重建的两份缓存。**`cache` 存放由已存附件生成的请求图片，缺失时从附件重新生成；`session-search` 是全文搜索索引，第一次搜索时重新建立；两者都不复制，由服务端在新位置重新生成（`src/move/tree.ts` 的 `REBUILDABLE_ENTRIES`）。会话投影缓存 `storages/session_projcache` 以及更早的单文件 `storages/session_projcache.json` 与其余数据一样复制、校验，并计入搬迁显示的大小：会话列表只从它读取每个会话的标题，而服务端只在某个会话被打开后才重新写它的记录，所以没有它的数据目录会把此后没打开过的会话全部列为未命名。一条记录只绑定从它所属会话日志读出的字段（格式版本、创建时间、工作目录和 fork 血缘），复制会逐字节带上这份日志，所以记录在新位置依然有效。同一卷上的搬迁直接改名整个目录，什么都不留下。

**数据目录不见了就停下启动,绝不回退到 `~/.dsh`。**指针指的目录打不开,或者身份对不上时,启动窗口会问:重试 再检查一次,选择数据所在的文件夹… 只接受标记与指针一致的文件夹,退出 就退出。指针读不出来时问文件夹,接受任何带标记的文件夹;它的 `data-location.json.bak` 副本读得出来时,提示还会用 使用这个位置 提出副本里的位置,因为它可能指着上次改动之前数据所在的地方,且只有那个文件夹带着副本记下的身份才接受。这样选中的文件夹也会写进终端的 `DSH_HOME`,见下文。这些提示按 `app.getLocale()` 在中英之间选择。

**更新的 `DSH_HOME` 覆盖指针。**有指针时,每次启动都读一次 `DSH_HOME`:从终端启动的应用读自身环境,否则 macOS 问登录 shell(`$SHELL -ilc`,最多五秒,只取这一个变量),Windows 读用户环境变量(`HKCU\Environment`,经 PowerShell)。与上次看到的值不同,就是在应用之外改过:文件夹带标记或本身是 Harness 主目录时,指针跟过去;否则启动窗口会问是用这个新位置(从空白开始)还是保持原位置。文件、指向不存在位置的链接,或标记读不出来的文件夹,做不成数据文件夹,这时只给保持原位置与退出;选了新位置却建不起来(磁盘没接上,或者你在那里没有写权限)时,会用同样的两个选项再问一次。两种回答都会记下,同一个值不会再问,保持原位置会把当前位置写回终端;读不到的值什么都不改。值为 `~/.dsh` 时,指的是这个链接指向的文件夹。`src/terminal-env.ts` 负责反方向的写入:Windows 写用户环境变量,改动会广播给正在运行的程序;macOS 在 `~/.zshrc`(或 `$ZDOTDIR/.zshrc`)里,bash 则在 `~/.bash_profile`、`~/.bash_login`、`~/.profile` 中第一个存在的文件里(跟随链接判断,也就是登录 bash 唯一会读的那个文件;目标不存在的链接像 bash 一样跳过,三个都不存在而其中有这样的链接时什么都不写,因为新建的文件会顶替磁盘没接上的那个;悬空的 `~/.zshrc` 同样处理),维护 `# >>> DSH data location >>>` 与 `# <<< DSH data location <<<` 之间的一段。写入一个已经存在、还没有应用这一段的文件时,先把它逐字节备份到 `<文件>.dsh-backup`;写入已经带着这一段的文件时不碰这份备份,所以它保存的是应用第一次加上这一段之前的文件,之后再搬多少次、你在这一段之外改过什么都一样;你手动删掉这一段后,下一次写入会重新备份。Windows 不保留旧值的副本,搬迁期间旧值只记在这次搬迁自己的记录里,搬迁结束即删。写入是原子的,块外的每个字节原样不变;这一段的行尾一律是 LF,CRLF 的文件里也一样,所以 shell 读到的值不带回车符;应用追加的这一段仍是文件最后一段时,删掉它后文件逐字节恢复原样。写完后应用会再问一次终端,记下它报出的值,所以仍压过这一段的值会在日志里记为未同步,而不会在下次启动被当成改动。你自己在这段之外写的赋值永远不改,而且会让这次写入作罢,日志记下它的文件与行号;fish 与其他 shell 不写。不用 `launchctl setenv`,因为它的值会比这段配置活得久,直到下次重启。

**`~/.dsh` 变成指向数据目录的链接,终端里的 `dsh` 于是看到同一份数据。**指针指向别处时,每次启动都会在 `~/.dsh` 不存在或是指向别处的链接时,把它做成指向数据目录的符号链接(Windows 上是目录联接);旧链接只删链接本身,从不跟随。那里的链接即使是你自己建的也会被改指向。`~/.dsh` 是真实目录或文件时原样保留并记进日志,因为替换它就等于删掉它。数据在没接上的磁盘上时,链接悬空,终端里的 `dsh` 在主目录下第一次写入时以 `ENOENT` 失败,什么都不创建。

## 服务器环境

服务器在用户主目录启动,环境为 GUI 继承环境加标准 shell PATH 条目(macOS GUI 应用以 launchd 的极简 PATH 启动)。`DEEPSEEK_API_KEY` 走常规凭据链(环境变量 → 托管存储 → `.env`),首启无 key 也能进 UI,在模型设置页补录。服务器输出追加到应用日志目录的 `dsh-server.log`,由 **帮助 → 查看日志** 打开;启动页只报告启动阶段,不再显示路径。主进程的异常与未处理拒绝也追加到同一个文件:`src/crash-log.ts` 在该文件打开后、更新器与服务器启动前就注册好处理器,而异常仍会弹框——是 `Error` 时,标题与正文与 Electron 拼出的完全一致;不是 `Error` 时按 `String(value)` 渲染,而 Electron 会打印 `undefined: undefined`。启动链跑在 `whenReady` 里,因此它自己的失败是以拒绝而不是异常的形式到来,同样被捕获并以同样的方式上报、同样弹框;在日志文件打开之前,这条上报记录写到 stderr。启动过程没有任何一处是沉默的,崩溃在屏幕上的样子也没有任何变化。

**打包后的启动会把安装目录告诉服务器。**`src/install-dir.ts` 把 `DSH_DESKTOP_INSTALL_DIR` 加进服务器子进程的环境,别处都不加:macOS 上是 `.app` 包,即 `process.resourcesPath`(`Contents/Resources`)往上两级;Windows 和 Linux 上是 `resources/` 所在的目录。它是为权限网关设的:内置的 0.6.0 把这个目录列进审查提示里应用自己的那几个目录:凡是网关审查调用的地方,审查模型被告知,认出一次调用要写入、移动或删除其中的内容时,把它转成问你。这是给审查模型的指令,不是网关强制的检查,完全权限下什么都不审。开发启动没有安装目录,什么都不设,绝不设成空值。`dsh-server.log` 用一行 `install dir:` 记下这个值。桌面组合层在模型的系统提示词里点名同一个目录。

**每次启动都把壳自己的目录告诉服务器。**`src/app-dirs.ts` 把三个变量加进服务器子进程的环境,别处都不加:`DSH_DESKTOP_USER_DATA_DIR`,即 Electron 的 `userData`(偏好设置、cookie、登录分区、`desktop-state.json`);`DSH_DESKTOP_LOG_DIR`,即 `dsh-server.log` 与崩溃报告写入的目录,macOS 上是 `~/Library/Logs/@deepseek-ai/dsh-desktop`,在 `userData` 之外;`DSH_DESKTOP_UPDATE_CACHE_DIR`,即 `updaterCacheDir()` 给出的 electron-updater 下载缓存,位于 `~/Library/Caches`、`%LOCALAPPDATA%` 或 `~/.cache` 之下。路径为空时不设变量。`dsh-server.log` 为每个变量记一行,行名就是变量名。桌面组合层(`@deepseek-ai/dsh-desktop-app`)在模型的系统提示词里把它们列为不要修改、移动或删除的目录,权限网关的审查提示把它们与安装目录列在一起;`tests/app-dirs.spec.ts` 钉住这些变量以及带上它们的服务器启动。

**服务器死掉时留下它最后写的几行,致命错误时还留下一份报告。**壳在服务器那个 Node 进程自己的命令行上加 `--report-on-fatalerror --report-uncaught-exception --report-directory=<日志目录> --report-exclude-env --report-exclude-network`,所以 V8 致命错误——首先是内存耗尽——会在 `dsh-server.log` 旁边写一份 `report.<日期>.<时间>.<pid>.<序号>.json`,不含环境变量(提供方的 key 就在那里),也不含网络接口。这些参数只属于这一个进程,不放进 `NODE_OPTIONS`,因为 agent 运行的每个 Node 程序都会继承它。异常只有在 CLI 装上自己的处理器之前才会产生报告;之后,处理器写进 `dsh-server.log` 的那行 stderr 就是记录。绕过 V8 的原生崩溃(例如 Windows 的退出码 `0xC0000409`)不写报告。`server exited unexpectedly` 这一行等死掉的服务器的两条输出管道都关闭后才写;若它启动的某个进程还占着管道,则在退出后 2 秒写,所以尾部带着服务器最后写的内容。在打出 URL 行之前就退出的启动按同样的条件上报,所以「内置插件」一节里的隔离扫描读到的是完整输出。

**加载不出服务出来的 UI 或渲染进程意外退出时,窗口都会在屏幕上和日志里说明。**每个应用窗口都为自己的页面往 `dsh-server.log` 写行:`did-finish-load` 时写 `window loaded <源与路径>`——若主框架自上次开始导航以来失败过,则写 `window showed the error page for <源与路径>`,因为 Chromium 那时会提交一张错误页并同样报加载完成——`did-fail-load` 时写 `window load failed: <错误码> <描述> (<源与路径>, main frame|subframe)`,`render-process-gone`(带原因与退出码)、`unresponsive`、`responsive` 和 `preload-error`(preload 文件名与脱敏错误信息)各写一行,并记录 `error` 级别的 `console-message`(脱敏来源与行号、遮蔽令牌、单条上限 500 字符、每 60 秒固定窗口限流 20 条,超限时记一条节流提示并在下一窗口开头补报被抑制条数)。URL 只记源与路径,因为服务出来的 UI 的 URL 带着启动令牌。服务出来的 UI 的每一次加载——第一次、重开窗口的那次、服务器换绑后的重新指向——都经过 `src/window-load.ts`:对该 UI 所在源的主框架加载失败时,1 秒后用同一个 URL 重试一次;再失败就重新加载启动页,把最后一个阶段「连接界面」标为失败,下面写 `界面没有加载出来:<描述> (<错误码>)`。正在显示服务出来的 UI 的渲染进程意外退出时(排除 `clean-exit`、窗口已销毁以及应用退出或系统关机/注销期间),监督器在 60 秒滑动窗口内于 1 秒后自动重新加载一次——位于 `/` 且无查询串时重新走带令牌的入口并保留 `#hash`,位于同源更深路径时保留当前地址——若 60 秒内再次退出则熔断并打开启动失败页,给出明确提示和「重新加载界面」按钮(`dsh-boot://reload`,仅在 `data:` 文档上拦截),同时菜单「重新加载 / 强制重新加载」(`Ctrl+R` / `Cmd+R`)也可从失败页重新加载服务出来的 UI 并重置重试与崩溃计数。只有新的一次加载——壳交给窗口的下一个 URL——才恢复重试机会;加载完成不算,因为 Chromium 对失败的加载也会报加载完成,针对的是它在同一 URL 下提交的错误页。`ERR_ABORTED`(-3)是被另一次导航替换掉的加载,只记日志、不重试。`did-fail-load` 只报网络层的失败——连接被拒或被重置、DNS、证书——HTTP 错误状态码会作为页面加载完成,所以那种情况只表现为一行 `window loaded`,之后再没有别的行。主实例每次启动还会在 `app.whenReady()` 之前先清理 `crashDumps` 目录(深度 ≤ 1,不碰元数据与符号链接),只保留最新的五份 `.dmp` 崩溃转储(`src/log-retention.ts` 的 `KEPT_CRASH_DUMPS`),随后以仅本地模式启动 Electron Crashpad(`uploadToServer: false`、`compress: false`),并在 `server diagnostic reports:` 旁边记录 `electron crash dumps:` 路径。

**服务器监听上一次启动时服务器用的端口,所以服务出来的 UI 保持同一个源;壳在整次运行期间自己占着这个端口,所以崩溃换绑也保持这个源。**web 客户端存在浏览器里的一切都属于源 `http://127.0.0.1:<端口>`:打开的会话(localStorage 里的 `dsh.sessions.current`)、对话草稿、自定义快捷键(`dsh.keybindings.v1`)、对话区宽度、右侧栏布局,以及登录 cookie。壳把正在运行的服务器的端口记为 `desktop-state.json` 里的 `serverPort`(`src/desktop-state.ts` 的 `setServerPort`),下一次启动在清理遗留服务器之后、渲染服务、更新服务、数据位置服务与 Office 引擎服务绑定各自端口之后（只有属主壳已消失——被重新托管，或父进程号已不再运行——的同源服务器才算遗留，因此同一安装的另一个活实例的服务器不会被清理）,经 `src/server-port.ts` 再次请求它。只有在 `127.0.0.1`、`0.0.0.0` 和 `::` 上都能监听成功,端口才算空闲(机器没有的地址族跳过),因为在 macOS 上,通配地址上的监听不妨碍在 `127.0.0.1` 上监听。随后壳自己绑定这个端口(`src/listen-socket.ts`),一直占到应用退出,并把它借给启动的每一个服务器子进程:子进程用 `--import` 加载 `lib/listen-handoff.mjs`(打包后的应用从 `app.asar.unpacked` 读取),经一条 IPC 通道收下套接字,在任何服务器代码运行之前关闭这条通道,然后用这个套接字代替 web 服务器自己的 `listen(port, '127.0.0.1')`。服务器死掉时端口仍由壳绑定着,下一个子进程在同一个套接字上监听,窗口重新加载回同一个源,打开的会话和草稿都还在。记住的端口不空闲,或在壳绑定之前被别的进程抢走,就退回系统挑的端口:那一次启动从一个新的空源开始,它的端口留给下一次。交接失败时(预加载报告失败、服务器在接过套接字之前退出,或打印了 URL 行却没有在套接字上监听),壳关闭套接字,往 `dsh-server.log` 写 `listen handoff unavailable (<原因>); this run changes origin on every crash rebind`,并像没有套接字时那样启动服务器;这次运行余下的时间里,意外退出会忘掉记住的端口,崩溃换绑用系统挑的端口。浏览器存储不会被复制到新源。状态文件的写入先把临时文件刷到磁盘再改名覆盖旧文件,文件被别的进程占着时(Windows 上的杀毒软件与索引服务会这样)短暂重试,仍失败就记日志。`dsh-server.log` 用一行 `server port:` 记下这次选择,在占着的套接字上运行时另有一行 `server listens on the socket this process holds` ([Agent Note](../../.agents/notes/implemented/feature/2026-09-27-desktop-shell-stable-origin.zh.md),[占用套接字](../../.agents/notes/implemented/feature/2026-10-03-desktop-shell-held-listen-socket.zh.md))。

**壳在每次启动的服务器起来之前、服务器意外退出时、以及应用退出时,删掉自己的浏览器会话 cookie。**服务出来的 UI 每登录一个服务器就留一条持久 cookie `dsh-auth-<主机加端口的哈希>`,换到新端口的启动、或没有占用套接字时的崩溃换绑,都会多出一条新名字的;浏览器按主机而不按端口发送 cookie,于是它们全部随每个发往 `127.0.0.1` 的请求一起发出。大约六十条之后,请求头超过 Node 的 16 KB 上限,服务器对插件包请求回 431,窗口报 `Failed to load plugins`。这条 cookie 也不绑定签发它的进程:它用 Harness home 保存的密钥签名,写明主机与端口,所以在过期之前,对同一端口上后来的服务器一直有效,而下一次启动请求的正是这个端口。本机进程要拿到一份副本,只能在没有服务器运行、窗口还在往那个端口发请求时,在那个端口上接受连接;只要窗口开着,web 客户端就会一直重连。壳占着端口时,别的进程做不到:两个服务器子进程之间,在 `127.0.0.1:<端口>` 上监听会得到 `EADDRINUSE`,窗口在这段时间发起的连接在套接字的队列里等下一个子进程来接,因为壳那份副本让套接字一直处于监听状态(在 macOS 上实测;在 Windows 上,libuv 第一次发送套接字时就在壳那份副本上调用 listen)。在 Windows 上,同一用户的进程设置 `SO_REUSEADDR` 后仍能绑定到这个地址上,就像它能绑定到正在运行的服务器的套接字上一样。没有占用套接字时,端口从服务器死掉那一刻起就空着。所以 `src/server-lifecycle.ts` 规定了步骤顺序:服务器意外退出时,先停掉壳自己的通知流,在壳没有占着端口时忘掉记住的端口,再删掉 cookie,然后才进入恢复阶梯,于是换绑、整个应用重启和停止对话框都从「壳自己的请求不带 cookie、也没有记住一个可能被别的进程拿走的端口」开始;崩溃换绑用占着的套接字,没有时用系统挑的端口;退出时先删 cookie 再停服务器,删除最多等 500 ms,停止信号无论如何都会发出;退出一旦开始,把应用带到前台(Dock、托盘、通知、第二次启动)什么也不做,所以不会给一个即将消失的服务器签发新 cookie;停止对话框还在屏幕上或已被关掉时,没有窗口时把应用带到前台会转到这个对话框,而不是打开一个连着已停止服务器的窗口,在对话框里重试成功后再打开窗口。删除之前被拿走的副本不会因删除而失效。`src/auth-cookies.ts` 删掉 `127.0.0.1` 上全部 `dsh-auth-*` cookie,每条按它自己的路径删;主机上别的 cookie 保留。删除失败只往 `dsh-server.log` 写一行,启动、恢复或退出照常继续。

**壳主动停掉服务器时,会给崩溃续跑插件留一个哨兵文件。**服务端插件 `@haoran/dsh-crash-resume` 会续跑被服务器崩溃或致命错误打断的 turn,而被停止请求打断的 turn 则挂起;光看会话日志分不出这两种情况:强杀或崩溃后这一轮在日志里保持打开,而服务器关停和致命错误一样,可能把正在跑的一轮以 `aborted`、原因 `disposed` 结束,插件对这种结束同样处理。所以壳在为退出、为安装更新、为搬数据、或因强制更新拦住启动而停服之前(只有最后这种 `reason` 是 `update`),由 `src/crash-resume-sentinel.ts` 写 `<Harness home>/crash-resume/intentional-stop.json`,内容是一行 `{"version":1,"at":<毫秒时间戳>,"by":"shell","reason":"quit"|"update"|"shutdown"}`;系统宣布关机、重启或注销时也写(`shutdown`;`src/session-end.ts` 在 Windows 上听窗口的 `session-end`,那时不会走退出流程,在 macOS 和 Linux 上听 `powerMonitor` 的 `shutdown`);Harness home 按壳自己的 `DSH_HOME` 解析,服务器继承的也是它。写入是同步、原子的——在同一目录写临时文件,fsync 后 rename 覆盖哨兵——所以停服指令发出前文件已经落盘。Windows 上只有壳会写,因为 `taskkill /T /F` 不让服务端代码运行;macOS 上插件收到 SIGTERM 时也写同一个文件,哪个 rename 最后落地,留下的都是一份完整内容。只有服务器子进程还在运行时才写:壳在恢复阶梯和停止对话框期间一直留着已崩溃服务器的句柄,所以崩溃之后的退出、更新安装或关机都不写;意外退出本身、多次崩溃后的整应用重启、启动超时、孤儿清扫,也都不写。写入失败时在 `dsh-server.log` 记一行 `[desktop] crash-resume sentinel:`,退出照常进行;代价是下次启动可能把本该挂起的一个 turn 续跑了。下一个服务器读取后删除这个文件;没装这个插件时文件会留着,只有一行,没有谁读它。更新安装失败后重启的服务器,会读到安装前那次停服留下的哨兵,把那次停服打断的 turn 挂起([Agent Note](../../.agents/notes/implemented/feature/2026-09-27-desktop-shell-crash-resume-sentinel.zh.md))。

**启动页与安装提示窗跟随应用主题。**两套色板都取自 web UI 自己的 token,所以无论哪一种模式,启动页与它交接给的应用都是同两种颜色。外观在窗口存在之前就定下——`backgroundColor` 决定页面加载期间画什么——顺序是:持久的 `ui-theme` 偏好,当它是显式的 `light` 或 `dark` 时优先;否则跟随系统(`nativeTheme.shouldUseDarkColors`),这也正是它默认值 `system` 的含义。这个偏好是 `~/.dsh/profiles/desktop-shell/cordis.patch.yml` 里的 `ui-theme` 条目;还没有这个条目的 profile(从 0.1.0-rc.33 升级后的第一次启动,设置迁移还没跑)改读 `~/.dsh/settings.yaml` 里的 `ui-theme.preference`。**显式设置优先于系统。****窗口在运行期间跟随应用画出的配色。**服务端 UI 在 macOS 上让文档保持透明,并把侧栏画成一层半透明着色,所以透出来的是窗口自己的背景。页面在根元素上公布它跟随的偏好和已经画出的配色,它的 preload 把两者经 `dsh-desktop:theme-report` 转给壳,壳据此更新窗口背景和 `nativeTheme.themeSource`;这样系统外观切换,或在设置里改主题,侧栏都会重绘在对应的底色上,而不是窗口打开时解析出的那一套。**帮助 → 关于** 给出版本与更新源地址。菜单栏文案与数据位置的提示按 `app.getLocale()` 在中英之间选择;其余对话框保持中文。

**服务出来的 UI 自己的加载页说应用的语言,并写产品名。**在启动页与第一个渲染出来的视图之间,窗口显示的是 web 客户端在语言加载之前的加载页(`packages/client/web/src/boot-page.ts`),上面的 `HARNESS`、`Loading plugins…` 和 `Failed to load plugins` 固定是英文。`src/app-boot-text.ts` 在应用窗口的每个页面上,于 `did-navigate` 时插入一份样式表、`dom-ready` 时再插一次,把这三段文字画成零字号,在原位置画出 `北冥`、`正在加载插件…` 和 `插件加载失败`,或 `Beiming` 与英文原文。语言取设置里选的那种——桌面 profile 补丁层的 `locale` 行,没有则 `settings.yaml`,读法与主题偏好相同——没有存选择时取 `app.getLocale()`。每次页面加载都重新读取,所以在设置里改了语言,从下一次重新加载或启动起生效。样式表按页面的 `data-dsh-boot`、`data-dsh-boot-spinner` 属性和子元素顺序选择,不依赖生成的类名,在其他页面上什么也匹配不到;`tests/app-boot-text.client.spec.ts` 用 web 客户端自己的 `BootPage` 检验这些选择器,那个页面的结构一变,那里就失败。窗口仍然没有 preload。

## Known Limitations and Deferred Work

- 通知打不开它所说的那个会话:web UI 把选中的会话放在内存里、URL 里什么都不放,壳没有地址可加载。补上这一点需要 web 客户端接受 URL 里的会话;届时壳这边只是 `loadURL` 的一个参数。
- macOS 已签名但未公证,所以由浏览器下载的副本首次运行仍需右键打开。公证需要 Apple 开发者账号;更新路径不需要。
- Windows arm64 与 Linux 桌面目标未构建;node-pty 预编译已覆盖 win32-arm64,缺口只是打包工作。
- 开发启动(`pnpm --filter @deepseek-ai/dsh-desktop-shell exec electron lib/main.js`)用的是检出目录的已构建 CLI 和 PATH 里的 Node,不是暂存资源。它还要求先跑 `pnpm --filter @deepseek-ai/dsh-desktop-app run bundle`,因为 `desktop-brand` 与 `desktop-server-log` 两行导入的是那个包的 `lib/`,而仓库构建不产出它。
- 日志只在启动时轮转:超过 10 MiB 的 `dsh-server.log` 改名为 `dsh-server.log.1`,覆盖上一份;Node 诊断报告与 Electron Crashpad `.dmp` 崩溃转储也各自只保留最新五份(`src/log-retention.ts`)。一次长时间运行可以让文件在下次启动前超过 10 MiB,而现在服务端的 logger 记录也和服务端输出一起进这个文件。
- 渲染服务按次启动、串行工作。同时受理四个请求、只渲染一个,所以一个把自己的期限用满才加载完的页面会占住这个位置,排在它后面的请求只拿得到自己那份期限剩下的部分——把 `timeoutMs` 提到 120 秒天花板的调用方,花掉的也是排在它后面那些请求的时间。
- 部分截图就是合成器当时画出来的那一帧:一个还在取样式表的页面,得到的是没有样式的文档,而不是画了一半的页面。有没有画出过任何东西(`firstPaint`)、load 事件有没有触发,由报告说出来;像素本身说不出。
- 壳的视口下限是每边 16 px,而 `@haoran/dsh-screenshot` 自己允许到 1。要求更小视口的 `screenshot` 调用在桌面端会被答以 400,在别处则由系统浏览器渲染。
- 只有壳的渲染服务能带上 `headers` 与 `cookies`。插件的另一个后端是一次性的 `--screenshot` 浏览器命令行,没有任何设置它们的办法,所以在没有这个服务的安装上,这样的调用会被拒绝,而不是以未登录状态渲染出来。
- 同一时刻只开一扇登录窗口。第二个 `POST /login` 会被答以 503 而不是排队,需要登两次的调用方只能一次一次来。
- 登录 partition 不会被壳过期或回收。用户登录留下的东西一直躺在磁盘上,直到有谁对那个 partition 调用 `DELETE /login-sessions`。
- 内置插件无法从 profile 侧钉到另一个版本。用 `dsh plugin --profile desktop-shell add` 安装同名包会在 profile 自己的 `node_modules` 里放一份,Loader 会先找到它,而 `resolveBundleDir` 仍从安装目录读取 patch 层——那样这一行来自一个版本、代码来自另一个版本。
- 上游的插件页没有逐包更新的操作,也没有撤回。经 `web` profile 来的插件用 `dsh plugin --profile web add <包>@latest` 更新,借同步维护的那条链接到达桌面。
- 壳停用或打了墓碑的迁移插件,只在 `dsh-server.log` 里被点名一次,界面上哪里都没有。
- 只有网关组合出来的 `config` 里带着桌面层的 `alwaysAsk` 时,`plugin_manager` 才会交给人。profile 自己的补丁层里 `config` 自带 `alwaysAsk` 的网关行会替换这张表,`src/settings-migration.ts` 对这样的行原样不动。
- 关掉的内置插件保持关闭,依赖核心补丁 `launcher-shipped-bundles` 让插件页列出内置插件。没有这个补丁的构建不列任何内置插件,而 `plugin_manager` 的 `set_bundle` 带 `enabled: false` 仍能关掉一个,那个内置插件随后一直关着,界面上没有入口能再打开;两者必须一起发。
- 在插件页重新打开的内置插件会追加在组合层之后,所以组合层针对它的那些行要到下一次启动把组合层挪到它之后才生效。
- 某个构建没带某个内置插件时,它会从 `dsh.profile.shipped` 里掉出去;之后重新带上它的构建会把它以打开状态加回来,即使用户之前关掉过它。
- Windows 的语音输入运行时只打了包、核对了在不在。`sherpa-onnx.node` 能不能在 `sherpa-onnx-win-x64` 里找到它的 DLL,要在真实 Windows 机器上录一次音才知道。
- 自带的 pnpm 是构建时钉住的版本,只有仓库自己的 `packageManager` 变了才会跟着变。它给每个平台的载荷增加约 19 MB,其中包含它全部四个平台的原生模块,因为它以单个 tarball 发布。
- 数据搬离某块盘之后,如果 profile 记着的 store 在那块盘上、而那块盘被拔掉了,这个 profile 在重新接上那块盘之前装不了、卸不了、也升级不了插件:pnpm 在那里建不出 store,插件管理器也从不把一个 profile 重装到另一个 store。没有 `storeDir` 设置时,pnpm 则会因为 store 变了而停下。这个 profile 的 `node_modules` 删掉之后,下一次启动会删掉这项设置,之后的安装就像没有这项设置时那样由 pnpm 自己挑 store。
- pnpm 装过东西的每个 profile 都会多出这一行 `storeDir` 和它的注释,不论它的数据有没有搬过。
- 桌面 profile 装过插件之后才出现的 `web` profile,首次同步不会复制它的 `pnpm-workspace.yaml`:那一行 `storeDir` 让桌面这份已经和模板不同;日志会列出要手动搬过去的那些插件的条目。
- 数据位置的提示是盖在启动页上的消息框,因为启动页收不了输入。开始搬迁的设置页由内置的 `@haoran/dsh-data-location` 画出。
- 搬迁的健康检查数的是磁盘上的会话目录而不是服务端列出的会话,比较被隔离的插件,不回读最近的几个会话;开始时记下的工作区条数不比较,因为检查时没有任何一方报这个数。
- 服务端在已切换搬迁的新位置上起不来时，应用手里没有它的句柄。还在运行的（比如到了 180 秒启动时限）会按自带 Node 可执行文件的路径在应用自己的子进程里找到，连同整棵进程树一起停掉；已经退出的找不到，它启动的进程会在回滚期间继续运行，除非它们跑的是自带的 Node 可执行文件——清理先前运行留下的服务端时会把这些杀掉。
- 搬迁窗口要等服务端和它启动的全部进程都停下才打开,而不是一确认就打开;在那之前应用窗口显示的是正在停掉的网页界面。实测约 0.6 秒,服务端停得慢时会更久:停止在 macOS 上最多等 10 秒、Windows 上 4 秒,之后最多再有三轮间隔半秒的强杀。
- 搬迁要两分钟里一次文件操作都没有才算卡住;取新位置指纹时走一整棵很大的目录树只算一次操作。
- 数据搬迁还没在 Windows 真机上跑过,所以它在那里停掉服务端进程树的做法(经系统自带 `powershell.exe` 列进程、经它的 `taskkill.exe` 结束进程)还没验证。
- 在 Windows 上，服务端的进程树经 `taskkill.exe` 停掉。它启动不了时，不管 Node 以 error 事件还是以抛错报出，都只会结束服务端本身，它启动的进程继续运行。下次启动清理先前运行留下的服务端时，能找到其中跑自带 Node 可执行文件的那些，但也是经 `taskkill.exe` 结束它们，所以它仍启动不了时，这些进程会继续运行。
- 位置改变之前就导出了 `DSH_HOME` 的终端会一直带着旧值,直到重新打开;从这样的终端启动的应用会把这个值当成更新的值。
- 这一段之后又加了内容、不再是文件最后一段时,删除只删它本身,不保证文件逐字节恢复原样。
- 在 rename 之前崩溃,会在配置文件旁(`<文件>.<pid>.tmp`)或指针旁(`<文件>.<pid>.<8 位十六进制>.tmp`)留下临时文件,之后没有任何步骤会删掉它。
- `data-location.json.bak` 每次写入都会被覆盖,只保留上一次写入之前的那一版。
- 写配置文件时只有应用自身环境里有 `$ZDOTDIR` 才认它;从访达打开的应用看不到 `~/.zshenv` 里设的值,会写 `~/.zshrc`。这种情况,以及在 `~/.zlogin` 这类 shell 之后才读的文件里赋值的 `DSH_HOME`,会让终端继续用它们自己的值;应用在 `dsh-server.log` 里把它们报为未同步,也不会跟回那个值。
- 有指针时,你自己在 `~/.dsh` 建的链接会被改指向数据文件夹;它原来指向的文件夹原样不动。
- 拒绝启动本应用的终端导出的 `DSH_HOME` 后,一旦配置文件写入得到确认,记下的是新开的终端看到的值,所以之后再从同一个终端启动还会就它的值再问一次。
- `~/.dsh` 悬空时,终端里的 `dsh` 报出的是一段原始的 `ENOENT` 调用栈,而不是一句说明磁盘没接上的话。
- 渲染进程无响应(`unresponsive`)仍只记日志不做自动处理;渲染进程意外退出(`render-process-gone`)在 60 秒内最多自动重新加载一次,再次退出则停在失败页等待用户手动重新加载,且本地 Crashpad 转储从不自动上传。
- 读屏软件可能把服务出来的 UI 的加载页读两遍:被替换的英文仍在文档里,只是画成零字号,而替换文字是 `::after` 内容,无障碍树同样会暴露它。样式表设不了 `aria-hidden`,而那个页面属于 `packages/client/web`。
- 在 macOS 的 App Translocation 下——带隔离标记的副本直接从「下载」里第一次启动时——`DSH_DESKTOP_INSTALL_DIR` 给出的是 macOS 实际运行应用的那个临时转移路径,而不是用户看到的那个 `.app`;第一次启动前先把应用移到「应用程序」里就不会这样。
- `@haoran/dsh-office-preview-notice` 没加载时——被移除、被停用或加载失败——服务端启动的进程会继承引擎的 `NODE_PATH` 一项。
- 0.2.3 的 `darwin-arm64` 和 `win32-x64` 引擎原生转换仍未验证。Windows 下载尚未在真机上运行；Defender 扫描解压后的引擎和 hoisted 布局下的路径长度也未验证。
- 引擎升级在被启动的那个构建里运行,所以只覆盖「更新到带有它的构建」这一步。不带它的构建——rc.36 及更早——启动时删掉除自己版本以外的每个引擎版本:退回这样的构建,或在同一个数据目录上来回切换两个构建,都会删掉另一个构建的引擎并重新询问下载。两个都带有它、但声明不同版本的构建在同一个数据目录上每切换一次,就不询问地重新下载一次。
- 引擎升级在任何网络上都会下载,和应用自身的更新一样:Electron 在 macOS 与 Windows 上都不报告按流量计费的连接。新引擎到位之前,更早的那个按它的解压大小留在盘上(见「Office 引擎服务」一节),下载的暂存目录再占差不多同样大小。
- 升级期间,提示显示的是首次下载时的「正在下载预览组件…」和它的取消按钮;它没有专门给升级的文案。

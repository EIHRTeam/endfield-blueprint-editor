# 终末地蓝图编辑器 · Windows 桌面版

桌面版是一个本地程序，包含编辑器、截图识别和录屏识别。网页版只有编辑器：可以打开桌面版导出的识别 JSON，但不提供识别功能。

- 双击即可使用，不需要安装 Python、不需要运行命令，也不用填写服务地址。
- 截图和录屏只在本机处理，不会上传。
- 识别时可以切到其他窗口。关掉窗口前如果识别还没完成，程序会先询问。
- 免安装版，没有任何安装步骤：解压后整个程序都在同一个文件夹里，编辑内容和日志也保存在程序目录的 `data\` 子文件夹下。想迁移或彻底清除，直接移动或删除整个文件夹即可。
- 如果程序目录不可写（例如放在只读介质上），才会改用 `%LOCALAPPDATA%\EndfieldBlueprintEditor`。

## 系统要求

- Windows 10 或 11，64 位
- Microsoft Edge WebView2 运行时：Windows 11 和更新过的 Windows 10 都已自带。如果缺少，程序会提示并打开微软的下载页面。
- 建议 8 GB 以上内存。在 8 核电脑上识别一段 10 秒的录屏约需 1 分钟，识别期间内存占用约 2 GB。

## 自己打包

需要在一台 Windows 电脑上打包。

### 1. 安装工具（只需一次）

| 工具 | 用途 | 下载 |
|---|---|---|
| Node.js 22.12 或更新版本 | 构建页面；自带的 corepack 会自动准备 pnpm | https://nodejs.org/ |
| Python 3.12（64 位） | 识别程序和打包。安装时勾选 “py launcher” | https://www.python.org/downloads/windows/ |

### 2. 运行打包脚本

在项目根目录打开 PowerShell，运行：

```powershell
powershell -ExecutionPolicy Bypass -File desktop\build_windows.ps1
```

第一次运行要下载依赖，大约需要 10–20 分钟；之后再打包约 5 分钟。脚本会依次：

1. 在 `.venv-desktop` 中创建独立的 Python 环境，并安装 [requirements.txt](requirements.txt) 中固定版本的依赖；
2. 构建桌面版页面（`dist-desktop`），并预先合成编辑器素材，所以程序打开时不需要再等素材；
3. 用 PyInstaller 打包；
4. 自检：启动打包好的程序，检查页面、识别素材、多进程、文字识别模型和视频解码都能用；
5. 在 `release\` 中生成 `EndfieldBlueprintEditor-<版本>-portable.zip`：免安装版，解压到任意文件夹后运行 `EndfieldBlueprintEditor.exe`。

可选参数：

- `-Clean`：删除打包环境后从头开始，依赖出问题时使用；
- `-Python "C:\Python312\python.exe"`：指定 Python，默认使用 `py -3.12`。

免安装 ZIP 约 150 MB，解压后约 350 MB。体积主要来自 OpenCV、文字识别模型和识别用的素材。

### 3. 在 Linux 上打包 Windows 版

PyInstaller 不能交叉编译，所以只有最后一步必须跑 Windows 代码；其余步骤都能在 Linux 上原生完成。
[build_windows_on_linux.sh](build_windows_on_linux.sh) 用**便携 Wine + Windows 嵌入式 CPython** 跑这一步：

```bash
./desktop/build_windows_on_linux.sh            # 完整打包，产物在 release/
./desktop/build_windows_on_linux.sh --check    # 只检查工具链
./desktop/build_windows_on_linux.sh --skip-web # 复用已有的 dist-desktop/
```

需要：Node 22.12+ / pnpm、带 Pillow 12.2.0 的 python3（脚本会优先用项目里的 `.venv-linux`）、curl、unzip。
首次运行会下载便携 Wine（约 96 MB）、Windows 嵌入式 CPython（约 11 MB）和依赖轮子，之后都会缓存在 `build/desktop/`。

要点与坑：

- **Wine 必须 ≥ 10**。Ubuntu 自带的 Wine 9 能安装 Python，但 `numpy 2.5` 一 import 就崩在 `ucrtbase.dll.crealf`，这条路线只能作废。
- 脚本用 **embeddable CPython** 而不是安装器：免 32 位 wine32、免 GUI/Xvfb，静默安装那套坑都没有。
- pip 必须先装 `setuptools wheel`，再用 `--no-build-isolation` 装 [requirements.txt](requirements.txt)，否则 `proxy_tools` 之类会报 `No module named 'setuptools'`。
- 嵌入式解释器的 `python312._pth` 必须把 `#import site` 取消注释，否则 pip 装的包全都不可见（该文件是 CRLF 换行，`sed` 不能锚 `$`）。
- 如果 `wineserver` 报 `/run/user/<uid>` 只读（容器/sandbox 里常见），脚本会自动用 `unshare -rm` 加一个临时 tmpfs 重跑；普通桌面不需要。
- 自检只能跑 `--serve` 和 `--self-test`：Wine 没有 WebView2，**窗口、文件对话框、pythonnet 必须在真机 Windows 10/11 上验收**。
- Wine 构建会排除自带的 `vcruntime140.dll` / `msvcp140.dll`，干净的真机若缺少 VC++ 运行库可能导致 `cv2`/`onnxruntime` 加载失败，必要时让用户装 VC++ 2019/2022 运行库。

### 4. 发布新版本

修改 [app.py](app.py) 中的 `VERSION`，再重新打包。新版本解压覆盖旧文件夹时，请保留其中的 `data\` 子文件夹，编辑内容就不会丢。

## 排查问题

- 程序日志：程序目录下的 `data\logs\app.log`（目录不可写时为 `%LOCALAPPDATA%\EndfieldBlueprintEditor\logs\app.log`）。
- 检查识别组件：`EndfieldBlueprintEditor.exe --self-test 报告.json`，结果写入报告文件。
- 开发者工具：`EndfieldBlueprintEditor.exe --debug`，可以打开 WebView2 开发者工具。
- 不打开窗口、只启动服务：`EndfieldBlueprintEditor.exe --serve`，然后用浏览器访问 http://127.0.0.1:47615 。
- 程序固定使用 47615 端口，编辑内容和这个地址绑定。如果端口被其他软件占用，程序会改用 47616–47624；改用其他端口后，看不到之前自动保存的内容，关掉占用端口的软件再重新打开即可。
- 再次双击图标不会打开第二个程序，只会把已经打开的窗口切到前台。

## 开发时直接运行

不打包也可以运行，Linux 和 macOS 上同样可用于调试：

```bash
pnpm build:desktop                          # 构建 dist-desktop 并预合成素材
python desktop/app.py --serve               # 浏览器访问 http://127.0.0.1:47615
python desktop/app.py                       # 打开窗口（需要 pip install pywebview）
```

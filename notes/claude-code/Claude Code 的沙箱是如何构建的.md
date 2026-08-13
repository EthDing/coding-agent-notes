# Claude Code 的沙箱是如何构建的

这篇文章会拆解 Claude Code 关于 sandbox 的一个开源项目，同时简单讲解这个项目所需要的前置知识。

本文的源码位置以 `sandbox-runtime@7f1792a` 和 `bubblewrap@2f55bae` 为准；调试截图来自 Ubuntu 上的另一份 checkout，因此截图中的行号可能不同。

## 什么是 sandbox？为什么 agent 需要 sandbox？

先看一下 Anthropic 的一篇工程博客。这篇博客内容比较多，大家可以慢慢看，这里我只总结一部分逻辑。

[How we contain Claude across products](https://www.anthropic.com/engineering/how-we-contain-claude)

Agent 有可能带来风险。风险由两部分构成：第一是模型发生错误行为的可能性，第二是单次错误可能造成的破坏程度。

从前我们没有必要给模型很高的权限，但是随着模型能力不断增强，给予 agent 丰富的权限能够带来更多收益，同时也引出了一个工程问题——如何限制错误的影响范围。

大体上有两种方法可以做到这一点：

1. **Human-in-the-loop**：通过向用户请求许可来避免 agent 做出意外的行为。
2. **约束（Containment）**：不依赖对每一步操作进行人工监督，而是通过沙箱、虚拟机、流量控制等方式来限制模型实际访问的边界。

Claude 有三种不同的产品——网页版、Claude Code 和 Claude Cowork。它们因为面向的用户群体不同，采取了不同的机制隔离 agent。其中 Claude Code 使用的是 "The human-in-the-loop sandbox"，这个隔离机制同时使用了两种办法。在这里，沙箱起到了两个作用：

1. 在操作系统层面限制 agent 的权限。
2. 减少用户审批的频率。因为随着用户看到的批准请求越多，用户对每一次请求投入的注意力就越少，久而久之这种人类监督也会变得越来越敷衍，从而失去预期中的作用。

为什么 Claude Code 能通过沙箱来减少用户审批的频率呢？因为沙箱把命令的文件系统和网络访问限制在预先确定的边界内，所以边界内的操作不再需要逐一依赖用户批准。Anthropic 在文章中给出的结果是：启用操作系统级沙箱后，Claude Code 的权限提示减少了 84%。

同时，这篇文章还提到他们开源了沙箱的代码。我们现在就去看一下这个项目。

## 简单阅读 sandbox-runtime 的 README

README 告诉了我们这些信息：

1. SRT（sandbox-runtime）是轻量级的，主要对进程起到两个作用：限制文件系统和限制网络。
2. SRT 利用的是操作系统内置的 sandboxing 机制。在 Linux 上使用的是 bubblewrap。（本文只讨论 Linux。）
3. SRT 有两种使用方式：
   - **作为命令行工具**：比如在 shell 命令前面加上 `srt`，后面的命令就被包裹起来了，执行 `echo` 的 bash 进程就会被限制。
   - **作为库**：事实上 Claude Code 是通过这种方式来使用沙箱的。也就是说，模型在使用工具的时候，harness 并没有在模型输出的 bash 命令前面直接拼一个 `srt` 然后执行，而是调用了这个库的函数。之所以这样做是因为 Claude Code 需要精细地改变沙箱的配置。

## 前置知识

在阅读 sandbox-runtime 的代码之前，我们首先要了解一下 bubblewrap 这个项目。在了解 bwrap 之前，还要了解一些 Linux 的基础知识。

这里基础知识不会讲得很详细，你可以通过以下资料来自行补充。我个人认为通过这些有限的资料再搭配 AI，就可以掌握需要的技术了。当然，如果你有需要，也可以去寻找更适合你的资料。

参考资料：

1. 《Linux/UNIX 系统编程手册》（Michael Kerrisk）
2. [Namespaces in operation](https://lwn.net/Articles/531114) — LWN 上关于 Linux Namespace 的系列文章
3. [A seccomp overview](https://lwn.net/Articles/656307) — LWN 上关于 seccomp 的介绍
4. [Socat: A general bidirectional pipe handler](https://www.linux.com/news/socat-general-bidirectional-pipe-handler/)

### 如何隔离计算机的资源

一个很古老的工具是 `chroot`（Change Root）命令。当一个进程被 chroot 修饰之后，进程的根目录就会被锁定为指定的位置。这个命令有一个缺点：被隔离的资源不够丰富。按照 UNIX 的设计哲学 "Everything is a file"，我现在连根目录都隔离了，那其余的所有资源都应该被隔离。但事实上 UNIX 的设计不是完全符合这个哲学的，很多资源并没有被抽象成文件，例如进程 ID、网络以及各种硬件资源。

进一步的技术是 **Linux Namespace**。它是一种更先进的隔离机制，由内核提供不同类型的资源视图隔离。从被 Namespace 隔离的进程视角看，某类系统资源可以呈现为一套独立视图。当前的 Linux 一共实现了 8 种不同类型的 Namespace：

| Namespace | Clone Flag | 隔离的资源 |
|-----------|-----------|---------|
| Cgroup | `CLONE_NEWCGROUP` | cgroup 根目录与层级视图 |
| IPC | `CLONE_NEWIPC` | System V IPC、POSIX 消息队列 |
| Network | `CLONE_NEWNET` | 网络设备、协议栈、端口等 |
| Mount | `CLONE_NEWNS` | 挂载点 |
| PID | `CLONE_NEWPID` | 进程 ID |
| Time | `CLONE_NEWTIME` | 启动和单调时钟 |
| User | `CLONE_NEWUSER` | 用户和用户组 |
| UTS | `CLONE_NEWUTS` | 主机名与 NIS 域名 |

```mermaid
flowchart TB
    subgraph host["宿主机内核"]
        subgraph ns1["Namespace A"]
            p1["PID 1, 2, 3"]
            n1["独立网络栈"]
            f1["独立挂载点"]
        end
        subgraph ns2["Namespace B"]
            p2["PID 1, 2"]
            n2["独立网络栈"]
            f2["独立挂载点"]
        end
        subgraph ns3["Namespace C"]
            p3["PID 1, 2, 3, 4"]
            n3["独立网络栈"]
            f3["独立挂载点"]
        end
    end

    style host fill:none,stroke:#666
    style ns1 fill:#1a1a2e,stroke:#4a9eff
    style ns2 fill:#1a1a2e,stroke:#4a9eff
    style ns3 fill:#1a1a2e,stroke:#4a9eff
```

Namespace 按资源类型提供隔离视图：不同 Namespace 中的进程可能看到不同的进程 ID、网络栈或挂载点，但并不意味着所有资源都彼此不可见，具体的可见关系取决于 Namespace 的类型和层级。

因为 sandbox-runtime 只使用了以下四种，所以我们重点讲一下。

**Mount Namespace** — 用来隔离各个进程看到的挂载点视图。可能有人联想到了 chroot，事实上 mount namespace 要强大得多，因为 chroot 只改变进程解析绝对路径时所看到的根目录，但是 mount namespace 能为进程创造一整套独立的文件系统。Bubblewrap 的做法是：先创建新的 Mount Namespace → 建立一个空的 tmpfs 根目录 → 再根据命令行参数把宿主路径 bind mount 进去。具体暴露哪些路径由调用者决定；在本文这次 SRT 默认配置的调试结果中，`--ro-bind / /` 让宿主根目录整体可读但只读，随后再叠加允许写入和拒绝访问的规则。

**User Namespace** — 主要是隔离用户 ID 和用户组 ID。也就是说，进程的 UID 和主机的 UID 是相互映射的。通过这个 namespace，我们可以在主机上以一个非 root 用户的身份创建一个 User Namespace，把进程的用户 ID 映射成 root 用户，让我们在进程内部拥有 root 权限。bwrap 之所以使用 User Namespace，就是想获取 namespace 内部的 root 权限，因为只有这样 bwrap 才能进行一些工作（比如创建其它 namespace）。在它完成需要 root 权限的工作后，它会主动丢弃部分 capabilities。

**PID Namespace** — 隔离的是进程 ID。这个 namespace 具有单向可见性：父 namespace 可以看到子 namespace 的进程 ID，但子看不到父，平级的 namespace 之间也不能互相看到。沙箱之所以使用这个 namespace，是因为 agent 可能使用某种命令通过进程访问我们不希望它访问的资源，通过隐藏宿主机的进程视图可以避免这一点。

补充两个小知识：第一，每个 PID Namespace 都需要一个 PID 为 1 的进程，这个进程需要回收孤儿进程和已经退出的子进程，所以如果我们创建了 PID Namespace，真正执行目标程序的通常是 PID 为 2 的进程。第二，UNIX 有一个 `/proc` 文件系统，它记载着 PID 信息，它展示哪个 PID Namespace 取决于被挂载时关联的 Namespace。所以为了防止 agent 通过这个文件看到真实的 PID，我们总是要通过 bwrap 把旧的 `/proc` 覆盖掉。

**Network Namespace** — 用来隔离网络设备、IP 地址、端口等网络资源。bwrap 创建一个新的 Network Namespace 后，进程无法直接使用宿主机的网卡和路由访问外部网络，但仍可使用该 Namespace 内部的 loopback。SRT 通过这种方式限制 agent 的联网能力。那 agent 怎么使用受限的网络呢？SRT 内部会启动两个 socat，分别作为 HTTP 和 SOCKS5 的代理入口；外部的 HTTP/SOCKS 代理服务器运行在 SRT 的 Node.js 进程内，这两个服务器会通过域名过滤检查 agent 的网络请求是否合规，然后由宿主机发起网络连接。

### 其他前置知识

**seccomp**（secure computing）是内核提供的一个功能，它可以禁止进程使用系统调用。它有两个模式：

- **Strict Mode**：进程只被允许使用 `read`、`write`、`_exit`、`sigreturn` 这四种系统调用。
- **Filter Mode**（也称 seccomp-BPF）：BPF 的全称是 Berkeley Packet Filter（伯克利数据包过滤器），这个过滤器被设计之初是用来过滤网络数据包的，seccomp 借用它来过滤系统调用。

实际上 bwrap 提供了 seccomp 选项，但是 sandbox-runtime 并没有选择使用。它生成的 Bash 脚本会先启动网络桥接所需的 socat，再启动内置的 `apply-seccomp` 程序执行用户命令。至于为什么这样做，后面会讲。

**socat**（Socket CAT）是 Linux 下的一个多功能网络工具。调试过 Linux 网络的人都用过 netcat，实际上 socat 是 netcat 的加强版。sandbox-runtime 使用 socat 在沙箱内部和宿主机分别建立转发节点：沙箱内的 socat 监听该 Network Namespace 自己的 `localhost:3128` 和 `localhost:1080`，再把流量转发到挂载进沙箱的 Unix Domain Socket；宿主机的 socat 则把 Unix Domain Socket 中的流量转发给宿主机上的 Mux 代理。之所以不用 netcat 是因为有一些旧版本的 netcat 不支持 Unix Domain Socket。

**tmpfs** 是一种文件系统，它不是完全驻留在磁盘上的，而是属于虚拟内存文件系统。bwrap 在创建新的 namespace 的时候，会挂载一个空的 tmpfs 作为沙箱的根目录。为什么用 tmpfs 而不是宿主机磁盘上的某个目录？我猜测是因为使用虚拟内存文件系统作为空目录的时候，如果 mount namespace 下的所有进程都退出了，tmpfs 会被自动卸载，退出的时候比较方便。

## bubblewrap

先看它的 README。

第一条描述就是：它的目的是让非特权用户构建沙盒环境，方法就是用 User Namespace。

这个项目的工作原理：它接收一组参数，先通过 `clone()` 为目标命令创建新的 Mount Namespace，并按需创建 User、PID、Network 等 Namespace；接着在独立的 Mount Namespace 中建立一个以 tmpfs 为根的新文件系统视图，通过 bind mount 选择性暴露宿主目录，并把部分路径设为只读、隐藏或替换；通过 User Namespace 获得构造沙箱所需的局部权限，完成挂载后再清除 capabilities；通过 PID Namespace 隐藏宿主进程，并运行一个极简 PID 1 回收子进程；通过 Network Namespace 移除宿主网卡和路由，只保留独立 loopback。所有边界配置完成后，Bubblewrap 才在其中 exec 目标程序，并在外部等待它退出、传递退出码和清理临时环境。

这个项目的源码都是调用操作系统底层的 API，而且核心代码只有几千行。如果大家有兴趣可以让 AI 和你讲一讲，很快就能看完。我们这里直接看 sandbox-runtime。

## sandbox-runtime 的核心逻辑

回顾一下：SRT 的两个作用（限制文件系统、限制网络），SRT 基于 bwrap 实现，有两种使用方式（CLI 和库）。

先看这个项目的入口文件的 `main` 函数。它首先 new 了一个 `Command` 对象，这个对象来自于 `commander` 这个包，用来定义一个命令行工具，然后链式调用给 program 取了个名字叫 `srt`，写了些命令行工具的描述。

这些都是一些辅助逻辑，不用管，对着注释简单看一下就好。我们主要看这两个调用：

```typescript
// src/cli.ts:212
await SandboxManager.initialize(runtimeConfig)

// src/cli.ts:304-309
const sandboxedCommand =
  await SandboxManager.wrapWithSandbox(command)
child = spawn(sandboxedCommand, {
  shell: true,
  stdio: 'inherit',
})
```

`initialize` 是初始化一些网络相关的东西，稍后看。

`wrapWithSandbox` 传入一个 command——就是原始的命令。举个例子，如果我们在命令行输入 `srt pwd`，那原始的 command 就是 `pwd`。把 `pwd` 传入函数后就得到了一个被包裹后的 command，然后启动一个子进程去执行它。

### 被包装后的命令长什么样

为了确认 `wrapWithSandbox` 实际返回了什么，我在 Ubuntu 中做了一次很简单的调试：在 `wrapWithSandbox` 返回之后、`spawn` 执行之前，临时加一行日志，打印 `sandboxedCommand`。

![在 wrapWithSandbox 与 spawn 之间打印 sandboxedCommand](../../assets/claude-code/srt-sandboxed-command-log.png)

编译后直接执行：

```bash
srt --debug pwd
```

日志先打印出原始命令：

```text
[SandboxDebug] command: pwd
```

随后打印出 `sandboxedCommand`。原始输出是一个很长的命令字符串，下面抽出与本文机制直接相关的部分，按结构换行；重复的代理兼容变量被省略，每次运行都会变化的 socket ID、代理端口和认证 token 则换成了占位符：

```bash
bwrap
  --new-session
  --die-with-parent
  --unshare-net
  --bind /tmp/claude-http-<SOCKET_ID>.sock /tmp/claude-http-<SOCKET_ID>.sock

  --setenv SANDBOX_RUNTIME 1
  --setenv TMPDIR /tmp/claude
  --setenv HTTP_PROXY  http://srt:<TOKEN>@localhost:3128
  --setenv HTTPS_PROXY http://srt:<TOKEN>@localhost:3128
  --setenv ALL_PROXY   http://srt:<TOKEN>@localhost:3128
  --setenv FTP_PROXY   socks5h://srt:<TOKEN>@localhost:1080
  --setenv CLAUDE_CODE_HOST_HTTP_PROXY_PORT  <MUX_PORT>
  --setenv CLAUDE_CODE_HOST_SOCKS_PROXY_PORT <MUX_PORT>

  --ro-bind / /
  --bind /home/dxj/.npm/_logs /home/dxj/.npm/_logs
  --tmpfs /etc/ssh/ssh_config.d
  --dev /dev
  --unshare-pid
  --unshare-user
  --cap-drop ALL
  --proc /proc
  --
  /usr/bin/bash -c '<下面这段 Bash 脚本>'
```

`bwrap` 后面真正执行的 Bash 脚本是：

```bash
socat TCP-LISTEN:3128,fork,reuseaddr \
  UNIX-CONNECT:/tmp/claude-http-<SOCKET_ID>.sock >/dev/null 2>&1 &

socat TCP-LISTEN:1080,fork,reuseaddr \
  UNIX-CONNECT:/tmp/claude-http-<SOCKET_ID>.sock >/dev/null 2>&1 &

trap "kill %1 %2 2>/dev/null; exit" EXIT

/home/dxj/sandbox/sandbox-runtime/vendor/seccomp/x64/apply-seccomp \
  /usr/bin/bash -c pwd
```

最后，命令返回了沙箱内的当前目录：

```text
/home/dxj/sandbox
```

可以看到，前面是一个巨大的 bwrap 命令的选项——大多数都是设置环境变量、设置 namespace、设置挂载文件之类的逻辑。如果你听懂了前置知识的话这些比较容易理解，我们先跳过。后面跟了一个 bash 脚本：先启动两个 socat，然后有一个 `trap`——这是一个退出清理的钩子，是一个事件监听器，当 shell 即将 exit 的时候把这两个 socat 后台任务 kill 掉。两个 socat 的标准错误输出被重定向到 `/dev/null`（不显示），接着用 `apply-seccomp` 这个内置的预编译程序来执行真正的命令。

这个 bash 脚本由 `buildSandboxCommand` 函数生成，源码如下：

```typescript
// src/sandbox/linux-sandbox-utils.ts:784-814
function buildSandboxCommand(
  httpSocketPath: string,
  socksSocketPath: string,
  userCommand: string,
  applySeccompPrefix: string | undefined,
  shell?: string,
  socatPath?: string,
): string {
  const shellPath = shell || 'bash'
  const socat = quote([socatPath ?? 'socat'])
  const socatCommands = [
    `${socat} TCP-LISTEN:3128,fork,reuseaddr UNIX-CONNECT:${httpSocketPath} >/dev/null 2>&1 &`,
    `${socat} TCP-LISTEN:1080,fork,reuseaddr UNIX-CONNECT:${socksSocketPath} >/dev/null 2>&1 &`,
    'trap "kill %1 %2 2>/dev/null; exit" EXIT',
  ]

  // apply-seccomp runs after socat so socat can still create Unix sockets.
  if (applySeccompPrefix) {
    const applySeccompCmd =
      applySeccompPrefix + quote([shellPath, '-c', userCommand])
    const innerScript = [...socatCommands, applySeccompCmd].join('\n')
    return `${shellPath} -c ${quote([innerScript])}`
  } else {
    const innerScript = [...socatCommands, `eval ${quote([userCommand])}`].join('\n')
    return `${shellPath} -c ${quote([innerScript])}`
  }
}
```

看完这个命令，你可能会有一些疑问：

- 为什么要设置这么多环境变量？是干什么用的？
- 为什么 bash 脚本内部要启动两个 socat 任务？
- 为什么不能直接运行原始命令，要用 `apply-seccomp` 这个内置的预编译程序？而不是使用 bwrap 自带的 seccomp 选项？

其实这一切都和网络有关，马上讲。

### 代码结构

`wrapWithSandbox`（`src/sandbox/sandbox-manager.ts:1497`）会根据用户的配置整理一些配置参数，然后把这些参数传给 `wrapCommandWithSandboxLinux`（`src/sandbox/linux-sandbox-utils.ts:1683`）。这个函数先创建一个 `bwrapArgs` 数组，再分阶段向里面加入环境变量、挂载规则、Namespace 和其他选项；最后通过 `buildSandboxCommand` 生成 bwrap 后面的 Bash 脚本，并使用 `quote` 把程序名和全部参数安全地拼成一个可以交给 `spawn` 执行的字符串。

`wrapCommandWithSandboxLinux` 里 bwrapArgs 的构建顺序大致是这样的：

```
bwrapArgs 构建阶段                              对应行号
─────────────────────────────────────────────────────────
1. 基础选项 (--new-session, --die-with-parent)   L1747
2. seccomp filter 路径解析                        L1751-1775
3. 违规观测 socket 挂载                           L1779-1797
4. 环境变量限制 (--unsetenv, --setenv)            L1799-1829
5. 网络限制 (--unshare-net, socket 挂载, 代理变量) L1833-1903
6. 文件系统限制 (--ro-bind, --bind, --tmpfs)      L1906-1916
7. PID namespace (--unshare-pid, --proc)          L1922-1949
8. 最终命令拼接                                   L1958-1987
```

### 网络代理：initialize 做了什么

回到 `initialize`（`src/sandbox/sandbox-manager.ts:584`），它负责在宿主机一侧提前建立一条网络出口。它创建了三个代理组件：HTTP 代理、SOCKS 代理和 Mux 代理。Mux 代理监听一个运行时分配的端口，下面记作 `<MUX_PORT>`。

这三个代理都在 `startMuxProxyServer`（`src/sandbox/sandbox-manager.ts:490`）中创建：

```typescript
// src/sandbox/sandbox-manager.ts:496-558（简化）
const httpProxyServer = createHttpProxyServer({ filter, proxyAuthToken, ... })
const socksProxyServer = createSocksProxyServer({ filter, proxyAuthToken, ... })
const muxProxyServer = createMuxProxyServer({ httpProxyServer, socksProxyServer })
```

这里说"三个代理"容易让人误以为存在三条独立的外部链路。更准确地说，Mux 接收到连接后只查看客户端发送的第一个字节（`src/sandbox/mux-proxy.ts:17`，SOCKS 的第一个字节是 `0x04` 或 `0x05`，HTTP 是 ASCII 字母），检查它是哪种协议，然后转发给对应的 HTTP 代理或 SOCKS 代理。Mux 只做一个简单的分流。

### 沙箱内外的网络通信

我们知道，bwrap 使用 `--unshare-net` 创建了新的 Network Namespace，沙箱中的 `127.0.0.1` 和宿主机的 `127.0.0.1` 已经不是同一个网络空间。即使宿主机代理监听在 `127.0.0.1:<MUX_PORT>`，沙箱内程序也不能直接连接它。因此 SRT 又在宿主机启动了一个 socat：它的一端监听 `/tmp/claude-http-*.sock` 这个 Unix Domain Socket，另一端连接宿主机的 `127.0.0.1:<MUX_PORT>`。

接下来，`wrapWithSandbox` 把这个 Unix Domain Socket 使用 `--bind` 挂载到沙箱里。Unix Domain Socket 是文件系统中的特殊文件，因此虽然沙箱和宿主机的 Network Namespace 已经分开，双方仍然可以通过这个被挂载进来的 socket 文件通信。这样就建立了一个穿过网络隔离边界的受控通道。

但多数应用程序并不支持把 Unix Domain Socket 当作 HTTP 或 SOCKS 代理地址。像 curl、Git、npm 这样的程序通常只认识：

```
http://localhost:3128
socks5h://localhost:1080
```

因此 bwrap 后面的 Bash 脚本又在沙箱内部启动了两个 socat：

```
localhost:3128 → Unix Domain Socket
localhost:1080 → Unix Domain Socket
```

第一个提供 HTTP 代理入口，第二个提供 SOCKS 代理入口。它们最后都进入同一个 Unix Domain Socket，再由宿主机 socat 转发到 Mux。完整链路就是：

```mermaid
flowchart LR
    subgraph sandbox["沙箱 (Network Namespace)"]
        A["沙箱内程序<br/>curl / git / npm ..."]
        B["socat<br/>:3128 HTTP"]
        C["socat<br/>:1080 SOCKS"]
    end

    subgraph host["宿主机"]
        D["Unix Domain Socket<br/>/tmp/claude-http-*.sock"]
        E["socat<br/>UDS → TCP"]
        F["Mux 代理<br/>:运行时端口"]
        G["HTTP 代理"]
        H["SOCKS 代理"]
    end

    I["真实服务器"]

    A -->|"HTTP_PROXY"| B
    A -->|"SOCKS_PROXY"| C
    B --> D
    C --> D
    D --> E
    E --> F
    F -->|"首字节=ASCII"| G
    F -->|"首字节=0x04/0x05"| H
    G --> I
    H --> I
```

现在也就能理解为什么需要设置那么多环境变量了。这些环境变量本身不是网络限制，它们的作用是告诉不同应用程序应该怎样进入这条受控链路。不同工具使用的变量并不统一：curl 和多数命令行程序读取 `HTTP_PROXY`、`HTTPS_PROXY`，有些只读取小写形式；Git SSH 通过 `GIT_SSH_COMMAND` 和 `ProxyCommand` 进入代理；gRPC、FTP、Docker 和 Google Cloud 又有各自的变量。SRT 必须同时设置多套变量，才能尽可能覆盖不同程序的代理约定。

代理地址里的 `srt:随机字符串` 是一次性的代理认证信息，宿主机代理会验证它，避免其他宿主机进程直接利用这个代理出口。

如果一个程序不读取这些代理环境变量，直接尝试连接外网，它不会绕过限制，而是会因为 Network Namespace 中没有可用的外部网络路径而连接失败。

我们知道，为 agent 设计沙箱肯定要考虑怎么限制 agent 的联网能力。这个功能被设计在外部代理中——例如 HTTP 代理会检查 agent 访问的是什么网站，然后根据域名和配置文件的规则决定是否放行（`src/sandbox/sandbox-manager.ts:290`，`filterNetworkRequest` 函数）。

## 为什么还需要 apply-seccomp

前面我们已经知道，SRT 为了让沙箱内部的程序访问受控网络，需要用 socat 把沙箱内的 TCP 代理端口转发到 Unix Domain Socket。socat 要建立这条连接，首先需要调用 `socket(AF_UNIX, ...)` 创建一个 Unix Domain Socket，然后再调用 `connect()` 连接被挂载进沙箱的 socket 文件。

但是，能够执行这套操作的不只有 SRT 启动的 socat。Agent 也可以在 Bash 中执行 `socat`、`nc -U` 等命令，或者运行一段程序，自己创建 Unix Domain Socket，再直接连接沙箱中可见的 Docker、SSH Agent、D-Bus 等本地服务。这样产生的通信不会经过 HTTP 或 SOCKS 代理，也就绕过了 SRT 的域名筛选。

因此，SRT 还需要使用 seccomp-BPF 限制最终运行的 Agent。查看源码（`vendor/seccomp-src/seccomp-unix-block.c:92-125`）可以发现，它在 `socket` 的第一个参数为 `AF_UNIX` 时拒绝调用，同时完全禁止三个 io_uring 系统调用：

```c
// vendor/seccomp-src/seccomp-unix-block.c:92-100
// 禁止创建 Unix Domain Socket
rc = seccomp_rule_add(ctx, SCMP_ACT_ERRNO(EPERM), SCMP_SYS(socket), 1,
                      SCMP_A0(SCMP_CMP_MASKED_EQ, 0xffffffff, AF_UNIX));

// vendor/seccomp-src/seccomp-unix-block.c:113-117
// 禁止 io_uring（Linux 5.19+ 可通过 IORING_OP_SOCKET 绕过上面的规则）
int io_uring_calls[] = {
    SCMP_SYS(io_uring_setup),
    SCMP_SYS(io_uring_enter),
    SCMP_SYS(io_uring_register),
};
```

第一条比较容易理解：直接禁止 Agent 创建新的 Unix Domain Socket。为什么还要禁止后面三个 io_uring 系统调用呢？源码注释写得很清楚：从 Linux 5.19 开始，程序可以通过 `IORING_OP_SOCKET` 请求让 io_uring 创建 socket。seccomp 无法检查 io_uring 的 SQE（它们在共享内存 ring 中），所以唯一安全的做法是直接禁用 io_uring。

### 为什么还需要内层 Namespace

但现在还有一个问题。沙箱内部用于网络桥接的 socat 已经提前启动，而且这个进程没有受到 seccomp 规则限制。如果 Agent 仍然能够看到这个进程，就可能通过 `/proc`、`ptrace` 等方式定位并控制它，再借用这个未受过滤的进程执行原本被禁止的操作。

所以 `apply-seccomp` 又创建了更内层的 User、PID 和 Mount Namespace。`apply-seccomp.c` 开头的注释画出了完整的进程布局：

```
// vendor/seccomp-src/apply-seccomp.c:10-17
bwrap init (PID 1)          ← 外层 PID ns，无 seccomp
└─ bash / socat ...         ← 外层 PID ns，无 seccomp
   └─ apply-seccomp [outer] ← 外层 PID ns，等待内层 init
      ════════════════════════════════ PID ns 边界
      └─ apply-seccomp [inner init] ← 内层 PID 1，PR_SET_DUMPABLE=0
         └─ user command            ← 内层 PID 2，seccomp 已应用
```

其中最核心的是 PID Namespace：内层的 Agent 看不到外层的 Bash 和 socat，也无法通过 PID 定位并控制它们。Mount Namespace 用来重新挂载 `/proc`，让 Agent 在 `/proc` 中只能看到内层 PID Namespace 的进程；User Namespace 则提供创建这些 Namespace 和重新挂载 `/proc` 所需的受限权限。

### 为什么不用 bwrap 自带的 --seccomp 选项

现在我们就可以回答之前提出的问题了：为什么 SRT 不在一开始就使用 bwrap 的 `--seccomp` 选项？

因为 seccomp 规则会被后代进程继承。SRT 的网络桥接必须先启动 socat，而 socat 又必须调用 `socket(AF_UNIX, ...)` 连接 Unix Domain Socket。如果 bwrap 一开始就安装这条过滤规则，后面启动的 socat 也会被禁止，网络桥接自然无法建立。

所以 SRT 必须延迟应用 seccomp。

```mermaid
sequenceDiagram
    participant bwrap as bwrap (外层)
    participant bash as bash 脚本
    participant socat as socat x2
    participant seccomp as apply-seccomp
    participant agent as 用户命令

    bwrap->>bash: 创建 Mount/User/PID/Net Namespace，exec bash
    bash->>socat: 启动 socat（需要 socket(AF_UNIX)）
    Note over socat: socat 成功创建 Unix Socket<br/>建立 TCP ↔ UDS 桥接
    bash->>seccomp: 启动 apply-seccomp
    seccomp->>seccomp: 创建内层 User/PID/Mount Namespace
    seccomp->>seccomp: 安装 seccomp-BPF 规则<br/>禁止 socket(AF_UNIX) + io_uring
    seccomp->>agent: exec 用户命令
    Note over agent: socket(AF_UNIX) 被禁止<br/>只能通过 TCP 代理端口出网
```

简单总结一下：Network Namespace 负责切断原来的外部网络；socat 和宿主机代理负责建立一条受控出口；seccomp 负责禁止 Agent 自己创建 Unix Domain Socket；内层 PID 和 Mount Namespace 则负责把 Agent 与没有应用 seccomp 的 socat 隔离开。先建立桥接，再收紧权限，这就是 SRT 延迟应用 seccomp 的原因。

## 补充：TLS 终止

启用 `network.tlsTerminate` 配置时，`initialize` 还会加载或生成一套 CA 证书（`src/sandbox/sandbox-manager.ts:627`）。普通 HTTPS 代理只需要根据域名判断连接是否合规，之后可以直接转发加密流量；但是在这种配置下，代理还需要解密 HTTPS，检查具体的 HTTP 请求，并根据配置过滤请求或修改请求内容（`src/sandbox/request-filter.ts`），因此必须在代理处终止 TLS。

这时，原本端到端的一条 TLS 连接会变成两条：

```mermaid
flowchart LR
    A["沙箱内 HTTPS 客户端"] -->|"TLS 连接 ①<br/>信任 SRT CA"| B["SRT 代理<br/>(解密 → 检查/修改 → 重新加密)"]
    B -->|"TLS 连接 ②<br/>使用系统根证书"| C["真实服务器"]
```

1. **沙箱内 → SRT 代理**：代理会为目标域名生成一张由 SRT CA 签发的证书（`src/sandbox/tls-terminate-proxy.ts:174`，`mintLeafCert`），而 SRT 通过 `SSL_CERT_FILE`、`CURL_CA_BUNDLE` 等环境变量让客户端使用包含这张 SRT CA 的信任列表，因此客户端会信任代理。
2. **SRT 代理 → 真实服务器**：代理使用系统正常的根证书以及额外配置的 CA 验证真实服务器。

这样，流量在两侧仍然受到 TLS 保护，但代理可以在中间看到解密后的 HTTP 请求，完成更细粒度的检查和修改，再重新加密并发送给真实服务器。

## 总结

sandbox-runtime 在 Linux 平台上，通过 bwrap 这个命令行工具把原本要执行的 bash 命令包装成了一个新命令。新命令不仅被 bwrap 修饰，而且还启动了网络代理——被允许发往外部网络的连接必须经过代理，由代理来检查网络请求是否合规；直接连接则会被 Network Namespace 阻断。同时，在建立了代理之后，通过预编译的 seccomp 来避免进程绕过网络限制。

到这里，我们主要拆解了 sandbox-runtime 的网络隔离：Network Namespace 先切断原有网络，socat 和代理建立受控出口，`apply-seccomp` 再封住 Unix Domain Socket 这条绕过路径。另一半核心能力——文件系统隔离——本文只展示了最终生成的 bwrap 参数，还没有继续追踪。感兴趣的读者可以从 `wrapWithSandbox` 如何整理 `denyRead`、`allowRead`、`allowWrite` 和 `denyWrite` 开始，再进入 `generateFilesystemArgs`，观察这些规则如何变成 `--bind`、`--ro-bind`、`--tmpfs` 和使用 `/dev/null` 实现的文件遮蔽。读完这条链路，SRT 在 Linux 上最核心的隔离逻辑就完整了。

除此之外，项目中还有一些和实际运行有关的辅助功能，感兴趣的话可以继续阅读源码。

> 注意：不是所有情况都如上所述。例如，如果沙箱处于某种配置下，会直接执行原始命令，或者不包含网络代理或 seccomp。具体的最终命令是灵活的。

在产品层面，沙箱通过把命令限制在确定的文件系统和网络边界内，减少了逐次审批的需要。不过 Claude Code 在源码中具体如何判断某条命令是否进入沙箱、何时仍需请求批准，不属于本文分析的 sandbox-runtime 范围，以后再看。

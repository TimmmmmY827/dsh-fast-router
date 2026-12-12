# DSH Fast Router

每次调用 fast/auto 时选择一个接入点和模型。同一会话的不同轮次可以换模型。只把有权接收同一份对话、代码和工具结果的模型放在一起。支持 Bearer 鉴权、OpenAI Chat Completions 兼容的文本模型，流式响应需标准 SSE 和 [DONE]。建议 Node.js 22 以上，无第三方运行依赖。

## 单个 DSH 进程

解压后在插件目录中打开 PowerShell，首次执行

~~~powershell
Copy-Item routes.example.json routes.json
node make-patch.mjs --default
~~~

编辑 routes.json，每个接入点与模型组合各占一项，id 唯一。baseURL 填到 /v1 或实际 API 根路径，远端要求 HTTPS。model 填实际模型 ID。apiKeyEnv 填密钥所在环境变量名。事先在启动 DSH 的环境中设置对应变量，示例为 EAST_KEY 和 WEST_KEY。不要把密钥写入文件。删除不用的示例路由。

检查 fast.yml 的 contextWindow，改为所有候选均支持的窗口，示例 128000 仅为占位。选择工具、思考参数和历史消息格式兼容的模型。插件不会自动计算输入 token 或转换异构模型的思考历史。单条路由可加 "tools":false 排除带工具声明的请求，或加 "maxOutput":8192 排除明确超过此输出上限的请求。网关不支持 stream_options 时加 "streamOptions":false。

每个新终端执行以下命令。DSH_ROUTER_KEY 是本机专用的随机口令。

~~~powershell
$env:DSH_ROUTER_CONFIG=(Resolve-Path ./routes.json).Path
$env:DSH_ROUTER_KEY=node -p "require('node:crypto').randomBytes(32).toString('hex')"
dsh --profile headless --patch ./fast.yml
~~~

可换成自己的 profile。--default 使该覆盖层默认使用 fast/auto。若仅供指定 Agent 使用，生成文件时省略 --default，在目标 Agent 设置 provider 为 fast、model 为 auto。显式绑定其他模型的 Agent 继续走原路。生成器不会覆盖已有 fast.yml，移动目录后更新其中的绝对路径。移除 --patch ./fast.yml 即可停用。修改 JSON 后重启，修改 port 时同步更新 YAML 的 baseURL。

## 多进程或频繁启动的 CLI

建议共享服务，避免端口冲突和重复测速。在一个终端设置上游密钥和 DSH_ROUTER_KEY，运行 node router.mjs routes.json 并保持运行。其他终端设置同一个 DSH_ROUTER_KEY，执行 dsh --profile headless --patch ./cordis.patch.example.yml。需要默认启用时先取消该文件最后四行的注释。此模式不要再加载 fast.yml。服务终端按 Ctrl+C 停止。

服务只监听本机。在有相同口令的 PowerShell 查询排序、首字毫秒、输出 tokens/s、剩余冷却毫秒和最近错误。日志中的 route 行是实际尝试的 ID。

~~~powershell
Invoke-RestMethod http://127.0.0.1:18761/status -Headers @{Authorization="Bearer $env:DSH_ROUTER_KEY"} | ConvertTo-Json -Depth 5
~~~

## 速度与费用

- 启动时并行给每个候选发送固定数字序列提示，输出上限 64 tokens，可能计费。默认 600 秒后由下一次调用触发刷新，跳过忙碌和冷却中的路由。首次无样本时等待探测。probeSeconds 设为 0 可关闭探测，靠真实流式调用逐步采样。
- 首个正文、推理或工具增量计作首字。成功流式样本权重 55%，历史权重 45%。所有候选都有有效吞吐时比较首字时间加预计剩余输出耗时。预计输出默认 512 tokens，取请求给出的更小上限。缺吞吐时比较首字。非流式请求使用已有排序，不更新速度。负载、缓存和任务长度都会影响实际结果。
- 首字默认等待 25 秒。上游错误或超时触发冷却，起始 30 秒，连续失败最多延长至 8 倍。输出前失败可将完整请求重发到下一候选，失败方也可能计费。已开始向客户端发送后插件不会重放，空闲 60 秒断开。DSH 自身重试策略独立生效。全部冷却时返回 503。多条线路同时失败时检查鉴权、模型名和网关对 stream_options、max_tokens 的支持。
- 运行 node --test router.test.mjs 可复测。已在 Node 24、DSH 0.2.2-rc.5 的 headless profile 上用临时配置和两个模拟网关验证 --patch 加载及选路。未对实际网关测速。

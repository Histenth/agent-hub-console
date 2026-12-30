# AgentHub DSH 余额桥接

此插件只读取 DSH 已登录账户的充值钱包和赠金钱包，并将金额写入 AgentHub 本地桥接文件；不保存账号 token，也不读取个人资料。

DSH 未登录时写入 `signed_out`，请求失败时写入 `failed`；AgentHub 不会把这些状态当成零余额。
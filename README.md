# dsh-skillgarden · 技能花园

DeepSeek Harness 的插件：**当一次任务换了条路才跑通，把那条经验并进对应的主题 skill，写盘前先问你。**

不是"每个任务存一个 skill"——那样一个月能有四十个，skill 目录塞满、每轮都在稀释注意力。
这里是**主题知识库**：抖音看不了就换截图、B 站要 cookie、YouTube 抓字幕，全进同一本《视频观看方式》。

## 它怎么判断"值得存"

不看失败了几次。失败多往往只是我把命令写错了，不值得记。
它认的信号是**路线替换**：工具 A 失败之后，换成工具 B 成功了。发生时才会在 system prompt 里插一段提醒（没信号的时候完全不插，不占字）。

提醒里只有事实（`read → pwsh`），判断"这条值不值得存"仍然交给模型，最后由你点头。

## 三道闸

1. **模板**：正文必须有 `## 硬事实` 和 `## 步骤`；每条硬事实要带"症状："——只写"要这样做"的条目，下次的模型不知道该不该信。
2. **合并校验**：旧正文里的硬事实，要么在新正文里还在，要么在 `dropped` 里写清楚为什么删。防止"合并"变成"覆盖"，把上个月踩的坑抹掉。
3. **凭证扫描**：正文会进模型上下文，也会跟着你走。命中 `npm_` / `ghp_` / `sk-` / `_authToken` / 明文密码 / 内网地址 → **直接拒写**，并告诉你是第几行。

## 上限

30 个主题。到 24 个开始提示"能并就别新建"，到 30 个**拦住新建**——只能并入已有主题，或者先删一个。
删是移进 `~/.dsh/skillgarden/trash/`，不是真删。

## 屏蔽名单

设置页 →「技能花园」→ 屏蔽名单。列进去的主题，以后遇到同类经验不再问你。

## 装

```
dsh plugin --profile desktop add dsh-skillgarden
```

设置页左侧出现「技能花园」。卸载：`dsh plugin --profile desktop remove dsh-skillgarden`。

## 文件落在哪

| 路径 | 是什么 |
| --- | --- |
| `~/.dsh/skills/<主题>/SKILL.md` | 主题 skill 本体（用户级，所有项目可用） |
| `~/.dsh/skillgarden/config.json` | 开关、屏蔽名单、上限 |
| `~/.dsh/skillgarden/manifest.json` | 哪些主题是花园写的、创建/更新时间 |
| `~/.dsh/skillgarden/log.jsonl` | 每次写入/删除一行 |
| `~/.dsh/skillgarden/trash/` | 删掉的（改名保存，可捞回） |

## 工具

| 工具 | 干什么 |
| --- | --- |
| `skillgarden_topics` | 列出主题，先看有没有能并入的 |
| `skillgarden_open` | 读全文，合并前必读 |
| `skillgarden_save` | 写回（新建或合并），过三道闸 |
| `skillgarden_remove` | 移进回收站 |

配套：**dsh-skilldex** 把全机 skill 列成图鉴，花园写进来的主题也在里面。

## 许可

MIT

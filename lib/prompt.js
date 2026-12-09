import { TOPIC_CAP } from './store.js'

export const SECTION_NAME = 'dsh-skillgarden:route-switch'
// 宿主目前是 sections.map(...).join() 直接拼，不排序；push 进去就落在末尾。
// 这个 order 只是惯例字段，别指望它控制位置——真要插到中间得 splice。
export const SECTION_ORDER = 10300

function call(pair, side) {
  const tool = side === 'failed' ? pair.failed : pair.ok
  const brief = side === 'failed' ? pair.failedBrief : pair.okBrief
  if (!brief) return tool
  return tool + '(' + brief + ')'
}

export function nudgeText(ctx) {
  const pairs = ctx.pairs || []
  const examples = pairs.map((p) => call(p, 'failed') + ' → ' + call(p, 'ok')).join('、')
  const lines = []
  if (ctx.reminder) {
    // 已经提醒过一次，模型当时选择"先把手上事做完"。这一版只说这一件事，不再重复整套做法。
    lines.push('【技能花园】上一条还没处理：' + (examples || '刚才那次换路线') + '。')
    lines.push('要么现在问用户要不要存（写就带 userConfirmed:true），要么明确说不存——别一直挂着。')
    return lines.join('\n')
  }
  lines.push('【技能花园】本轮出现路线替换：' + (examples || '先失败后换路成功') + '。')
  lines.push('先看两边动的是不是同一个东西——同一个仓库 / 同一个 URL / 同一个文件。只是"上一步没成、下一步随手成功了"不算换路线的经验，别记。')
  lines.push('如果那条"换条路才通"的经验下次还会用得上（原因反直觉，或者踩上去的症状可复现），**先问用户保不保留，同意之后再写**。')
  lines.push('做法：skillgarden_topics 看已有主题 → 有对应的就 skillgarden_open 读全文 → 改完 skillgarden_save 写回（带 userConfirmed:true；合并校验会挡住被丢掉的旧事实）；没有对应主题才新建，而且要先确认没有能并入的。')
  const capLine = '当前 ' + ctx.count + '/' + ctx.cap + ' 个主题'
  const flakyTools = [...new Set((ctx.pairs || []).filter((p) => p.flaky).map((p) => p.failed))]
  if (flakyTools.length) {
    lines.push('注意：' + flakyTools.join('、') + ' 那次失败像网络抖动或超时——先判断是不是巧合，别把偶然当经验。')
  }
  lines.push(capLine + (ctx.atCap ? '，已到上限：这次只能并入已有主题；要腾地方必须先问用户删哪个（skillgarden_remove 也要 userConfirmed）。' : ctx.nearCap ? '，接近上限，能并入就并入。' : '。'))
  if (Array.isArray(ctx.blocked) && ctx.blocked.length) {
    lines.push('用户屏蔽过这些主题，不要再提议：' + ctx.blocked.join('、') + '。')
  }
  lines.push('规矩：写盘前先问用户（"要不要把这条并进《主题名》？能省掉 X"），用户同意才 save；一条都不值得存就直接不提。')
  return lines.join('\n')
}

export function fallbackCap(cap) {
  return Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : TOPIC_CAP
}

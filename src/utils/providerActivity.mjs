// Only the server's display-safe projection is rendered. Never inspect native response payloads.
export function displayActivities(message) {
  if (message?.metadata?.responses_display_ciphertext) return [];
  const activities = message?.metadata?.responses_display;
  return Array.isArray(activities) ? activities.filter(a => a && ['hosted_tool','citations'].includes(a.event)).map((activity, index)=>({ type:'provider_activity', activity, provider_namespace:message._msg_id, provider_key:`${message._msg_id || ''}:${index}` })) : [];
}

const TOOL_NAMES = {x_keyword_search:'X 关键词检索',x_semantic_search:'X 语义检索',x_user_search:'X 用户检索',x_thread_fetch:'X 线程读取'};
const TERMINAL = new Set(['completed','failed','cancelled','incomplete']);
export function safeCitationMarkdown(sources) {
  if (!Array.isArray(sources)) return '';
  const seen = new Set(), lines = [];
  for (const source of sources) {
    let url; try { url = new URL(source?.url); } catch { continue; }
    if (!['https:','http:'].includes(url.protocol) || url.username || url.password || seen.has(url.href)) continue;
    seen.add(url.href);
    const title = (typeof source.title === 'string' ? source.title : url.href).replace(/[\r\n]/g,' ').replace(/[\\`*_[\]<>]/g,'\\$&');
    lines.push(`- [${title}](<${url.href.replace(/[<>]/g,c=>encodeURIComponent(c))}>)`);
  }
  return lines.length ? `来源\n\n${lines.join('\n')}` : '';
}

// Only explicitly displayable search inputs; never spread native event/credential fields.
const INPUT_FIELDS = ['query','search_query','mode','username','handle','usernames','exclude_usernames','allowed_x_handles','excluded_x_handles','from_date','to_date','post_id','thread_id','url','thread_url','image_url','video_url','limit','count','min_score_threshold','enable_image_understanding','enable_video_understanding'];
function safeSearchArguments(activity) {
  let raw = activity.arguments;
  if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch { raw = null; } }
  const result = {};
  for (const key of INPUT_FIELDS) {
    const value = raw && typeof raw === 'object' && !Array.isArray(raw) && Object.hasOwn(raw,key) ? raw[key] : activity[key];
    if (typeof value === 'boolean' || typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))) result[key] = value;
    else if (Array.isArray(value) && value.every(v=>typeof v==='string')) result[key] = value;
  }
  return result;
}

/** Display-safe projection only. No guessed arguments, timestamps, output or local execution. */
export function upsertProviderDisplay(blocks, activity, namespace = '') {
  if (!activity || !['hosted_tool','citations'].includes(activity.event)) return blocks;
  const scope = `${namespace}:${activity.response_id || ''}:${activity.event}`;
  const aliases = ['id','call_id','item_id','output_index'].filter(k=>activity[k] != null).map(k=>`${scope}:${k === 'output_index' ? 'index' : 'id'}:${activity[k]}`);
  const matches = blocks.map((block,i)=> (block.provider_aliases || [block.provider_key]).some(key=>aliases.includes(key)) ? i : -1).filter(i=>i>=0);
  const index = matches[0] ?? -1;
  const previous = index >= 0 ? blocks[index] : null;
  const key = previous?.provider_key || aliases[0] || null;
  const allAliases = [...new Set([...matches.flatMap(i=>blocks[i].provider_aliases || []), ...aliases])];
  let next;
  if (activity.event === 'citations') {
    const content = safeCitationMarkdown(activity.citations);
    if (!content) return blocks;
    next = {type:'text', content, provider_key:key, provider_aliases:allAliases, display_kind:'citations', source:'provider_projection'};
  } else {
    const matchedInfo = matches.map(i=>blocks[i].provider_activity).filter(Boolean);
    const oldStatus = matchedInfo.find(info=>TERMINAL.has(info.status))?.status || previous?.provider_activity?.status;
    const reported = String(activity.type || '').includes('input') && String(activity.type || '').endsWith('.done') ? oldStatus || 'in_progress' : activity.status;
    const status = TERMINAL.has(oldStatus) ? oldStatus : reported;
    const info = {...previous?.provider_activity, event:'hosted_tool', provider:activity.provider || previous?.provider_activity?.provider, name:activity.name || previous?.provider_activity?.name, status};
    info.arguments = {...Object.assign({}, ...matchedInfo.map(info=>info.arguments)), ...safeSearchArguments(activity)};
    let rawResult = activity.result;
    if (typeof rawResult === 'string') { try { rawResult = JSON.parse(rawResult); } catch { rawResult = null; } }
    info.result = Object.assign({}, ...matchedInfo.map(info=>info.result));
    for (const field of ['result_count','post_count','user_count','x_posts_fetched','x_users_fetched','status','summary']) {
      const value = rawResult?.[field];
      if ((['status','summary'].includes(field) && typeof value==='string') || (Number.isSafeInteger(value) && value >= 0)) info.result[field] = value;
    }
    const mapped = {completed:'completed',failed:'failed',cancelled:'cancelled',incomplete:'incomplete',in_progress:'running',running:'running'}[status] || 'unknown';
    next = {type:'tool',execution:'server',tool_name:'provider_hosted_tool',display_label:TOOL_NAMES[info.name] || info.name || '供应商工具活动',
      status:mapped,provider_key:key,provider_aliases:allAliases,provider_activity:info,source:'provider_projection',
      ...(Object.keys(info.arguments).length?{arguments:JSON.stringify(info.arguments)}:{}),
      ...(Object.keys(info.result).length?{result:JSON.stringify(info.result)}:{})};
  }
  if (index < 0) return [...blocks,next];
  return blocks.flatMap((b,i)=>i===index?[next]:matches.includes(i)?[]:[b]);
}

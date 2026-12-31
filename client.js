/**
 * dsh-ecom-autopilot 前端工作台（oil-ui 极简风 · 纯商品卡闭环）
 *
 * 同时支持：
 *   1) DeepSeek Harness Desktop 原生加载（window.__ModuleLoader__.load + sidebar.panellist / main）
 *      - 点击「开始执行」自动创建真实 DSH Agent 会话并派发指令（使用 ecom-autopilot 预设 + ego-browser）
 *      - 在重任务流弹窗内原生嵌入 DeepSeek Harness 会话任务流窗口，实时查看 Agent 思考、工具调用与浏览器动作
 *   2) 独立本地预览服务（window.__EcomAutopilotMount）
 */
(function () {
  var PACKAGE_ID = 'dsh-ecom-autopilot';
  var DEFAULT_API_BASE = '/ecom-autopilot';
  var PANEL_ID = 'ecom-autopilot';
  var PANEL_LABEL = '实况图文RSI';

  var TASK_META = {
    generate_image: {
      cmd: 'generate_image',
      skillName: 'generate-image',
      skill: 'Skill: 商品卡主图生成',
      rule: '垫图一步出图，锁定商品主体像素与磁吸环有无；生成阶段不因标题重复拦截（支持多次重做择优），通过底价/违禁词校验后自动存为副卡并入队发布台，7 天查重仅在发布前对同载体已上架作品生效。',
      steps: ['1. 读取商品与爆款参考', '2. 垫图生成商品卡主图', '3. 继承主卡组装副卡', '4. 本地硬锁校验并入队'],
    },
    publish_product: {
      cmd: 'publish_product',
      skillName: 'publish-product',
      skill: 'Skill: 商品卡发布',
      rule: '按主卡资料发布副卡，仅替换新主图/标题/详情首图；每条随机间隔 15~45s，遇登录或验证立即暂停回写等待验证并支持断点续跑。',
      steps: ['1. 本地底价与一致性校验', '2. Ego (Lite) 复制主卡', '3. 增量替换主图与标题', '4. 回写平台 ID 同步赛马榜'],
    },
    fetch_metrics: {
      cmd: 'fetch_metrics',
      skillName: 'fetch-metrics',
      skill: 'Skill: 赛马数据同步',
      rule: 'Script-First 优先拦截 XHR/Fetch JSON 取数；遇登录失效或加载异常只返回 errors 触发熔断，严禁覆盖历史数据或误判为零曝光。',
      steps: ['1. 连接平台数据后台', '2. 拦截 XHR JSON 提取数据', '3. 完整性校验与异常熔断', '4. 更新赛马榜与记忆权重'],
    },
    delist_product: {
      cmd: 'delist_product',
      skillName: 'delist-product',
      skill: 'Skill: 零曝光副卡下架',
      rule: '本地硬锁仅放行 cardType === 副卡 && orders === 0 && exposure === 0 且满连续零曝光天数商品；严禁下架主卡或历史出单链接，下架后沉淀禁止词。',
      steps: ['1. 硬锁核验可下架副卡', '2. Ego (Lite) 执行下架', '3. 沉淀负向禁止词根', '4. 更新赛马榜下架状态'],
    },
  };

  function getItemContentType(item) {
    if (!item) return 'card';
    if (item.contentType === 'video' || item.videoId || item.douyinVideoId) return 'video';
    if (item.contentType === 'note' || item.noteId || item.douyinNoteId || item.xhsNoteId) return 'note';
    return 'card';
  }

  function describeQueueBatch(items) {
    var list = Array.isArray(items) ? items : [];
    var counts = { card: 0, note: 0, video: 0 };
    list.forEach(function (it) { counts[getItemContentType(it)] += 1; });
    var total = list.length;
    var activeTypes = ['card', 'note', 'video'].filter(function (k) { return counts[k] > 0; });
    var primary = activeTypes.length === 1 ? activeTypes[0] : (activeTypes.length > 1 ? 'mixed' : 'card');
    var labelMap = { card: '商品卡', note: '带货图文', video: '带货视频' };
    var shortMap = { card: '商品卡', note: '图文', video: '视频' };
    var summary = '';
    if (total === 0) {
      summary = '0 条待发记录';
    } else if (primary !== 'mixed') {
      summary = total + ' 条' + labelMap[primary];
    } else {
      var parts = activeTypes.map(function (k) { return counts[k] + ' ' + shortMap[k]; });
      summary = total + ' 条（' + parts.join(' · ') + '）';
    }
    return { total: total, counts: counts, primary: primary, summary: summary };
  }

  // 动作目录（S9）：以「能力」为键，按 platforms[].capabilities 渲染与取值，平台差异只在 byPlatform 覆盖里。
  // 未声明该能力的平台既不会出现按钮，也不会被选为动作平台。
  var CAP_CATALOG = {
    'card.publish': {
      title: '商品卡发布',
      cmd: 'publish_card',
      skill: 'publish-product',
      rule: '通过 Ego (Lite) 按主卡资料编码复制商品，仅替换新主图/标题/详情首图；每条随机间隔 15~45s，遇登录或验证暂停并支持断点续跑。',
      steps: ['1. 本地底价与一致性校验', '2. Ego (Lite) 复制主卡', '3. 增量替换主图与标题', '4. 回写平台 ID 同步赛马榜'],
      byPlatform: {
        xhs: {
          cmd: 'list_xhs_product',
          title: '商品卡上架',
          rule: '通过 Ego (Lite) 打开小红书千帆发布商品页（ark.xiaohongshu.com/app-item/good/create），上传主图、填标题、售价（严禁低于底价）与库存并提交上架。',
          steps: ['1. 本地底价与合规校验', '2. Ego (Lite) 打开千帆传主图', '3. 填标题售价库存并提交', '4. 回写商品 ID 同步知识库'],
        },
      },
    },
    'card.relist': {
      title: '商品卡重新上架',
      cmd: 'relist_card',
      skill: 'publish-product',
      rule: '通过 Ego (Lite) 定位已下架商品卡并执行重新上架，核验售卖状态并留存网页截图凭证。',
      steps: ['1. 定位已下架商品 ID', '2. Ego (Lite) 点击上架', '3. 核验售卖中状态凭证', '4. 同步赛马榜与产品库'],
    },
    'note.publish': {
      title: '图文发布',
      cmd: 'publish_note',
      skill: 'publish-note',
      rule: '通过 Ego (Lite) 打开发布页，上传 3~9 张 3:4 组图、填标题正文与话题并挂载已上架商品卡发布；遇登录验证暂停并支持断点续跑。',
      steps: ['1. 本地挂车与合规校验', '2. Ego (Lite) 上传图文配图', '3. 填文案并挂车', '4. 回写作品 ID 同步赛马榜'],
      byPlatform: {
        xhs: {
          cmd: 'publish_xhs_note',
          rule: '通过 Ego (Lite) 打开小红书千帆发布页（ark.xiaohongshu.com/app-note/publisher?source=noteCreation-CreateCard），上传静态图文、填标题正文与话题并发布；实况动态图走「入相册 + 扫码发」。',
          steps: ['1. 本地合规与图片校验', '2. Ego (Lite) 打开千帆上传图文', '3. 填标题正文话题并发布', '4. 回写笔记 ID 同步赛马榜'],
        },
      },
    },
    'video.publish': {
      title: '视频发布',
      cmd: 'publish_video',
      skill: 'publish-video',
      rule: '通过 Ego (Lite) 打开短视频发布页，上传 9:16 带货视频（≤100MB）、填标题正文话题并挂载已上架商品卡发布；遇登录验证暂停并支持断点续跑。',
      steps: ['1. 本地视频与挂车校验', '2. Ego (Lite) 上传带货视频', '3. 填文案并挂载商品卡', '4. 回写视频 ID 同步赛马榜'],
    },
    'note.sync': {
      title: '图文取数',
      cmd: 'fetch_note_metrics',
      skill: 'fetch-note-metrics',
      rule: 'Script-First 优先拦截 XHR/Fetch JSON 取曝光、商品点击与成交订单；登录失效或异常立即熔断保护历史数据。',
      steps: ['1. 连接作品分析页', '2. 拦截 XHR JSON 提取数据', '3. 完整性校验与异常熔断', '4. 更新赛马榜与记忆权重'],
      byPlatform: {
        xhs: {
          cmd: 'fetch_xhs_metrics',
          rule: '连接小红书创作者后台与千帆后台，自动认领手机端已发实况笔记并回写曝光、点击、互动与成交订单；未登录时熔断暂停。',
          steps: ['1. 连接创作者后台', '2. 拉取曝光/点击/互动与千帆成交', '3. 自动认领手机端已发笔记', '4. 更新赛马榜与进化信号'],
        },
      },
    },
    'video.sync': {
      title: '视频取数',
      cmd: 'fetch_video_metrics',
      skill: 'fetch-video-metrics',
      rule: '连接短视频分析页，优先拦截 XHR/Fetch JSON 获取播放、商品点击与成交订单；登录失效或异常立即熔断保护历史数据。',
      steps: ['1. 连接短视频分析页', '2. 拦截 XHR JSON 提取数据', '3. 完整性校验与异常熔断', '4. 更新赛马榜与记忆权重'],
    },
    'card.sync': {
      title: '商品卡取数',
      cmd: 'fetch_card_metrics',
      skill: 'fetch-metrics',
      rule: 'Script-First 拦截 XHR/Fetch JSON 取商品曝光、点击与成交订单；异常只回 errors 熔断，绝不覆盖历史数据。',
      steps: ['1. 连接商品分析页', '2. 拦截 XHR JSON 提取数据', '3. 完整性校验与异常熔断', '4. 更新赛马榜与记忆权重'],
    },
    'products.sync': {
      title: '店铺商品同步',
      cmd: 'sync_products',
      skill: 'fetch-metrics',
      rule: '分页扫描店铺「售卖中」商品，严格按编码/商品 ID 去重，仅导入产品库缺失商品的主图、详情图、SKU 与属性。',
      steps: ['1. 扫描在售商品列表', '2. 比对编码过滤已有商品', '3. 拉取详情并离线存素材', '4. 逐条实时落库产品库'],
      byPlatform: {
        xhs: {
          cmd: 'sync_xhs_products',
          rule: '连接小红书千帆商品管理页（ark.xiaohongshu.com/app-item/list/shelf）扫描在售商品，按商品 ID 去重，增量导入缺失商品的主图、SKU 与底价。',
          steps: ['1. 扫描千帆在售商品', '2. 比对商品 ID 过滤已有档案', '3. 下载主图与 SKU 信息', '4. 逐条实时落库知识库'],
        },
      },
    },
    'note.cleanup': {
      title: '图文清理',
      cmd: 'cleanup_note',
      skill: 'cleanup-note',
      rule: '防误删硬锁仅放行 orders === 0 && exposure === 0 的图文，严禁清理已出单或有曝光作品；清理后沉淀禁止词。',
      steps: ['1. 硬锁核验零曝光图文', '2. Ego (Lite) 隐藏/删除作品', '3. 沉淀负向禁止词根', '4. 更新赛马榜状态'],
    },
    'video.cleanup': {
      title: '视频清理',
      cmd: 'cleanup_video',
      skill: 'cleanup-video',
      rule: '防误删硬锁仅放行 orders === 0 && exposure === 0 的视频，严禁清理已出单或有播放作品；清理后沉淀禁止词。',
      steps: ['1. 硬锁核验零播放视频', '2. Ego (Lite) 隐藏/删除视频', '3. 沉淀负向禁止词根', '4. 更新赛马榜状态'],
    },
    'card.cleanup': {
      title: '商品卡下架',
      cmd: 'delist_card',
      skill: 'delist-product',
      rule: '本地硬锁仅放行 cardType === 副卡 && orders === 0 && exposure === 0 且满连续零曝光天数的商品；严禁下架主卡或历史出单链接。',
      steps: ['1. 硬锁核验可下架副卡', '2. Ego (Lite) 执行下架', '3. 沉淀负向禁止词根', '4. 更新赛马榜下架状态'],
    },
  };

  function capsOfPlatform(plat) {
    return (plat && Array.isArray(plat.capabilities)) ? plat.capabilities : [];
  }

  // 能力 → 可用平台（/state.platforms 只含已启用平台，未声明能力即不出现）
  function platformsWithCap(data, cap) {
    var rows = (data && Array.isArray(data.platforms)) ? data.platforms : [];
    return rows.filter(function (p) { return p && capsOfPlatform(p).indexOf(cap) >= 0; });
  }

  function pickPlatform(data, caps, preferred) {
    var wanted = Array.isArray(caps) ? caps : [caps];
    for (var i = 0; i < wanted.length; i += 1) {
      var list = platformsWithCap(data, wanted[i]);
      if (preferred) {
        var hit = list.filter(function (p) { return p.id === String(preferred).toLowerCase(); })[0];
        if (hit) return hit;
      }
      if (list.length > 0 && !preferred) return list[0];
    }
    return null;
  }

  function skillOfPlatform(plat, cap) {
    return (plat && plat.skills && plat.skills[cap]) ? plat.skills[cap] : '';
  }

  // 多个能力取并集（保持 /state.platforms 的顺序），用于「混合载体」这类多能力入口。
  function platformIdsForCaps(data, caps) {
    var ids = [];
    (Array.isArray(caps) ? caps : [caps]).forEach(function (cap) {
      platformsWithCap(data, cap).forEach(function (p) {
        if (ids.indexOf(p.id) < 0) ids.push(p.id);
      });
    });
    return ids;
  }

  function platformLabelOf(data, id) {
    var rows = (data && Array.isArray(data.platforms)) ? data.platforms : [];
    var hit = rows.filter(function (p) { return p && p.id === id; })[0];
    return (hit && hit.label) || String(id || '');
  }

  // 队列目标条目（与 resolveTaskMeta 同口径），供发布平台候选计算复用。
  function queueItemsForState(data, refs) {
    var queue = (data && Array.isArray(data.queue)) ? data.queue : [];
    var ids = (refs && Array.isArray(refs.queueIds)) ? refs.queueIds : [];
    if (ids.length > 0) {
      return ids.map(function (id) { return queue.find(function (q) { return q.id === id; }); }).filter(Boolean);
    }
    return queue.filter(function (q) { return q && q.checked && q.publishStatus !== 'published' && q.publishStatus !== 'pending_claim'; });
  }

  // 目录条目 → 核对行文案；平台差异走 byPlatform，缺平台声明时退回通用条目（不出现该平台名）。
  function actionMeta(cap, plat, fallback) {
    var entry = CAP_CATALOG[cap] || null;
    if (!entry) return fallback || null;
    var ov = (plat && entry.byPlatform && entry.byPlatform[plat.id]) || {};
    var skillName = skillOfPlatform(plat, cap) || ov.skill || entry.skill;
    return {
      cmd: ov.cmd || entry.cmd,
      skillName: skillName,
      skill: 'Skill: ' + (plat ? plat.label : '') + (ov.title || entry.title),
      rule: ov.rule || entry.rule,
      steps: ov.steps || entry.steps,
    };
  }

  function resolveTaskMetaBase(command, contextRefs, data, fallbackContext) {
    var base = TASK_META[command] || TASK_META.generate_image;
    var refs = contextRefs || {};
    var fb = fallbackContext || null;
    var queue = (data && Array.isArray(data.queue)) ? data.queue : [];
    var race = (data && Array.isArray(data.raceMetrics)) ? data.raceMetrics : [];

    if (command === 'edit_product_video') {
      return {
        cmd: 'edit_product_video',
        skillName: 'product-video-edit',
        skill: 'Skill: 电商主图视频剪辑与组装商品卡',
        rule: '审片抽帧 → Ken Burns 运镜调色 → 原创配乐 → 验收落库并按默认模版组装商品卡',
        steps: ['审片抽帧', '运镜配乐', '验收成片', '组装商品卡'],
      };
    }

    if (command === 'publish_product') {
      if (refs.mode === 'relist') {
        return actionMeta('card.relist', pickPlatform(data, 'card.relist', refs.publishPlatform), base);
      }
      var targetItems = [];
      if (Array.isArray(refs.queueIds) && refs.queueIds.length > 0) {
        targetItems = refs.queueIds.map(function (id) {
          return queue.find(function (q) { return q.id === id; });
        }).filter(Boolean);
      } else if (queue.length > 0) {
        targetItems = queue.filter(function (q) { return q.checked && q.publishStatus !== 'published' && q.publishStatus !== 'pending_claim'; });
      }
      var primary = targetItems.length > 0
        ? describeQueueBatch(targetItems).primary
        : (fb && fb.site === 'douyinNote' ? 'note' : (fb && fb.site === 'douyinVideo' ? 'video' : 'card'));
      if (primary === 'note') {
        return actionMeta('note.publish', pickPlatform(data, 'note.publish', refs.publishPlatform), base);
      }
      if (primary === 'video') {
        return actionMeta('video.publish', pickPlatform(data, 'video.publish', refs.publishPlatform), base);
      }
      if (primary === 'mixed') {
        return actionMeta('card.publish', pickPlatform(data, 'card.publish', refs.publishPlatform), Object.assign({}, base, {
          cmd: 'publish_batch',
          skill: 'Skill: 多载体批量发布',
          rule: '按每条队列载体（商品卡 / 图文 / 视频）自动路由对应平台包的发布脚本与本地硬锁校验；随机间隔 15~45s，遇登录验证暂停并支持断点续跑。',
          steps: ['1. 本地多载体硬锁校验', '2. Ego (Lite) 按载体路由发布', '3. 写入素材并上架/挂车', '4. 回写作品 ID 同步赛马榜'],
        }));
      }
      return actionMeta('card.publish', pickPlatform(data, 'card.publish', refs.publishPlatform), Object.assign({}, base, { cmd: 'publish_card' }));
    }

    if (command === 'generate_image') {
      if (refs.mode === 'generate_scenes') {
        return {
          cmd: 'generate_scenes',
          skillName: 'generate-image',
          skill: 'Skill: 使用场景图生成',
          rule: '基于产品目标人群的使用场景，纯文生图生成第一人称视角、手机原相机 26mm 真实自然随手拍空场景背景照（不含商品/人手/文字），自动存入产品详情「使用场景」Tab，供后续改背景直接参考。',
          steps: ['1. 读取产品人群与使用场景', '2. 编排第一人称实拍场景描述', '3. 即梦生成真实空场景图', '4. 落库产品「使用场景」Tab'],
        };
      }
      var genCt = (refs.mode === 'regenerate_video' || refs.mode === 'regenerate_video_cover')
        ? 'video'
        : (refs.mode === 'regenerate_note_slot' ? 'note' : (refs.contentType || 'card'));
      if (genCt === 'note') {
        if (refs.mode === 'assemble_note') {
          return {
            cmd: 'assemble_note',
            skillName: 'publish-note',
            skill: 'Skill: 组装实况图文',
            rule: '锁定同案例同源实况素材，由大模型创作极简高转化小红书文案并推入待发布。',
            steps: ['1. 锁定同源实况', '2. 创作爆款文案', '3. 组装推入待发布'],
          };
        }
        return {
          cmd: refs.mode === 'regenerate_note_slot' ? 'regenerate_note_slot' : (refs.imageMode === 'cover_only' ? 'generate_note_cover' : 'generate_note'),
          skillName: 'publish-note',
          skill: refs.imageMode === 'cover_only' ? 'Skill: 图文封面生成' : 'Skill: 图文生成',
          rule: '遵循高转化实拍图文准则（强审美氛围 + 真人手机实拍 UGC），支持生成 3:4 封面、实况复刻或 0 积分复用套图。',
          steps: ['1. 选图与读取档案', '2. 策划标题正文与话题', '3. 生成封面/组图素材', '4. 本地硬锁校验并入队'],
        };
      }
      if (genCt === 'video') {
        var isVidCov = refs.mode === 'regenerate_video_cover' || refs.videoMode === 'cover_only';
        return {
          cmd: refs.mode === 'regenerate_video_cover'
            ? 'regenerate_video_cover'
            : (refs.mode === 'regenerate_video' ? 'regenerate_video' : (isVidCov ? 'generate_video_cover' : 'generate_video')),
          skillName: 'publish-video',
          skill: isVidCov ? 'Skill: 视频封面生成' : 'Skill: 视频生成',
          rule: isVidCov
            ? '按主题从商品主图自动优选垫图生成 9:16 竖屏封面，原主图视频保持不变，通过违禁词与挂车校验后自动入队发布台。'
            : '优先基于商品主图视频全能参考生成（无主图视频时自动降级首帧图生视频），支持只加文案（字幕声音）、只改背景、只加文案和背景三模式，严格保持商品主体与参考背景与事实一致。',
          steps: isVidCov
            ? ['1. 按主题优选封面垫图', '2. 策划标题正文与封面标', '3. 生成 9:16 封面并沿用视频', '4. 本地硬锁校验并入队']
            : ['1. 读取商品档案与禁止词', '2. 策划运镜脚本与口播文案', '3. 生成/复用 9:16 视频', '4. 本地硬锁校验并入队'],
        };
      }
      return Object.assign({}, base, {
        cmd: refs.mode === 'regenerate_slot' ? 'regenerate_slot' : 'generate_card',
      });
    }

    if (command === 'fetch_metrics') {
      if (refs.mode === 'sync_products') {
        return actionMeta('products.sync', pickPlatform(data, 'products.sync', refs.syncPlatform), base);
      }
      var fCt = refs.contentType || (fb && fb.site === 'douyinNote' ? 'note' : (fb && fb.site === 'douyinVideo' ? 'video' : 'all'));
      if (fCt === 'all') {
        // 未指定载体：只有显式选过平台才展示该平台的取数文案，否则沿用通用「赛马数据同步」。
        if (!refs.platform) return base;
        return actionMeta('note.sync', pickPlatform(data, ['note.sync', 'card.sync', 'video.sync'], refs.platform), base);
      }
      var syncCaps = fCt === 'video'
        ? ['video.sync', 'note.sync']
        : (fCt === 'card' ? ['card.sync', 'note.sync'] : ['note.sync', 'card.sync']);
      var fPlat = pickPlatform(data, syncCaps, refs.platform);
      var fCap = fPlat
        ? (syncCaps.filter(function (c) { return capsOfPlatform(fPlat).indexOf(c) >= 0; })[0] || syncCaps[0])
        : syncCaps[0];
      return actionMeta(fCap, fPlat, base);
    }

    if (command === 'delist_product') {
      var delCt = refs.contentType || (fb && fb.site === 'douyinNote' ? 'note' : (fb && fb.site === 'douyinVideo' ? 'video' : ''));
      if (!delCt && Array.isArray(refs.raceIds) && refs.raceIds.length === 1) {
        var rHit = race.find(function (r) { return r.id === refs.raceIds[0]; });
        if (rHit) delCt = getItemContentType(rHit);
      }
      if (delCt === 'note') {
        return actionMeta('note.cleanup', pickPlatform(data, 'note.cleanup', refs.platform), base);
      }
      if (delCt === 'video') {
        return actionMeta('video.cleanup', pickPlatform(data, 'video.cleanup', refs.platform), base);
      }
      if (delCt === 'card') {
        return actionMeta('card.cleanup', pickPlatform(data, 'card.cleanup', refs.platform), Object.assign({}, base, { cmd: 'delist_card' }));
      }
      return Object.assign({}, base, { cmd: 'cleanup_zero' });
    }

    return base;
  }

  function resolveTaskMeta(command, contextRefs, data, fallbackContext) {
    return resolveTaskMetaBase(command, contextRefs, data, fallbackContext);
  }

  var ICONS = {
    send: '<svg class="ea-ico" viewBox="0 0 24 24"><path d="M22 2L11 13"/><path d="M22 2l-7 20-4-9-9-4 20-7z"/></svg>',
    plus: '<svg class="ea-ico" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>',
    refresh: '<svg class="ea-ico" viewBox="0 0 24 24"><path d="M21 12a9 9 0 1 1-2.6-6.4"/><path d="M21 3v6h-6"/></svg>',
    upload: '<svg class="ea-ico" viewBox="0 0 24 24"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>',
    arrowLeft: '<svg class="ea-ico" viewBox="0 0 24 24"><path d="M19 12H5"/><path d="M12 19l-7-7 7-7"/></svg>',
    chevronLeft: '<svg class="ea-ico" viewBox="0 0 24 24"><polyline points="15 18 9 12 15 6"/></svg>',
    chevronRight: '<svg class="ea-ico" viewBox="0 0 24 24"><polyline points="9 18 15 12 9 6"/></svg>',
    x: '<svg class="ea-ico" viewBox="0 0 24 24"><path d="M18 6L6 18M6 6l12 12"/></svg>',
    bot: '<svg class="ea-ico" viewBox="0 0 24 24"><rect x="3" y="8" width="18" height="12" rx="2"/><path d="M12 8V4H8"/><circle cx="9" cy="14" r="1"/><circle cx="15" cy="14" r="1"/></svg>',
    play: '<svg class="ea-ico" viewBox="0 0 24 24"><polygon points="6 4 20 12 6 20 6 4"/></svg>',
    sparkles: '<svg class="ea-ico" viewBox="0 0 24 24"><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z"/></svg>',
    imagePlus: '<svg class="ea-ico-lg" viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>',
    loader: '<svg class="ea-ico ea-spin" viewBox="0 0 24 24"><path d="M21 12a9 9 0 1 1-6.2-8.56"/></svg>',
    enter: '<svg class="ea-ico" viewBox="0 0 24 24"><polyline points="9 10 4 15 9 20"/><path d="M20 4v7a4 4 0 0 1-4 4H4"/></svg>',
    edit: '<svg class="ea-ico" style="width:12px;height:12px" viewBox="0 0 24 24"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/></svg>',
    trash: '<svg class="ea-ico" style="width:12px;height:12px" viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>',
    arrowUp: '<svg class="ea-ico" viewBox="0 0 24 24"><path d="M12 19V5"/><path d="M5 12l7-7 7 7"/></svg>',
    sliders: '<svg class="ea-ico" style="width:13px;height:13px" viewBox="0 0 24 24"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/></svg>',
  };

  var STYLES = [
    '.ea-root{font-family:Inter,-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;background:#fafafa;color:#18181b;font-size:13px;line-height:1.45;min-height:100%;height:100%;overflow:auto;-webkit-font-smoothing:antialiased;box-sizing:border-box}',
    '.ea-root *,.ea-root *::before,.ea-root *::after{box-sizing:border-box}',
    '.ea-mono{font-family:"JetBrains Mono",ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace}',
    '.ea-ico{width:14px;height:14px;stroke:currentColor;fill:none;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round;flex-shrink:0}',
    '.ea-ico-lg{width:18px;height:18px;stroke:currentColor;fill:none;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}',
    '.ea-spin{animation:ea-spin .9s linear infinite}',
    '@keyframes ea-spin{from{transform:rotate(0)}to{transform:rotate(360deg)}}',
    '.ea-header{background:#fff;border-bottom:1px solid #e4e4e7;position:sticky;top:0;z-index:30}',
    '.ea-header-in{max-width:1180px;margin:0 auto;padding:0 24px;height:56px;display:flex;align-items:center;justify-content:space-between;gap:16px}',
    '.ea-brand{display:flex;align-items:center;gap:10px;min-width:0}',
    '.ea-logo{width:28px;height:28px;border-radius:6px;background:#18181b;color:#fff;display:flex;align-items:center;justify-content:center;font-weight:600;font-size:12px;flex-shrink:0}',
    '.ea-title{font-weight:600;color:#18181b;font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.ea-header-r{display:flex;align-items:center;gap:12px;flex-shrink:0}',
    '.ea-status{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:#71717a}',
    '.ea-dot{width:6px;height:6px;border-radius:999px;background:#10b981}',
    '.ea-main{max-width:1180px;margin:0 auto;padding:24px 24px 96px;display:flex;flex-direction:column;gap:20px}',
    '.ea-tabsbar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:16px;border-bottom:1px solid #e4e4e7;padding-bottom:12px}',
    '.ea-tabs{display:flex;align-items:center;gap:24px}',
    '.ea-tab{background:none;border:none;border-bottom:2px solid transparent;padding:0 0 12px;margin-bottom:-13px;font-size:12px;font-weight:500;color:#71717a;cursor:pointer;font-family:inherit}',
    '.ea-tab:hover{color:#18181b}',
    '.ea-tab.active{color:#18181b;font-weight:600;border-bottom-color:#18181b}',
    '.ea-tab-cnt{color:#a1a1aa;margin-left:4px}',
    '.ea-kpi{display:flex;align-items:center;gap:14px;font-size:12px;color:#71717a}',
    '.ea-kpi strong{color:#18181b;font-weight:600}',
    '.ea-kpi strong.em{color:#059669}',
    '.ea-vsep{width:1px;height:12px;background:#e4e4e7}',
    '.ea-toolbar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px}',
    '.ea-toolbar-l,.ea-toolbar-r{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
    '.ea-seg{display:inline-flex;align-items:center;border:1px solid #e4e4e7;background:#fff;border-radius:6px;padding:2px}',
    '.ea-seg-btn{border:none;background:transparent;padding:4px 10px;border-radius:4px;font-size:12px;font-weight:500;color:#52525b;cursor:pointer;font-family:inherit}',
    '.ea-seg-btn.sm{font-size:11px;padding:3px 8px}',
    '.ea-seg-btn:hover{color:#18181b}',
    '.ea-seg-btn.active{background:#18181b;color:#fff}',
    '.ea-input{border:1px solid #e4e4e7;background:#fff;border-radius:6px;padding:6px 10px;font-size:12px;color:#18181b;font-family:inherit;outline:none}',
    '.ea-input:focus{border-color:#18181b}',
    '.ea-select{border:1px solid #e4e4e7;background:#fff url("data:image/svg+xml,%3Csvg xmlns=\'http://www.w3.org/2000/svg\' width=\'12\' height=\'12\' viewBox=\'0 0 24 24\' fill=\'none\' stroke=\'%2371717a\' stroke-width=\'2\' stroke-linecap=\'round\' stroke-linejoin=\'round\'%3E%3Cpath d=\'m6 9 6 6 6-6\'/%3E%3C/svg%3E") no-repeat right 9px center;border-radius:8px;padding:6px 28px 6px 10px;font-size:12px;color:#18181b;font-family:inherit;outline:none;appearance:none;-webkit-appearance:none;cursor:pointer;transition:border-color .14s}',
    '.ea-select:hover{border-color:#d4d4d8}',
    '.ea-select:focus{border-color:#18181b}',
    '.ea-btn{display:inline-flex;align-items:center;gap:6px;border:1px solid #e4e4e7;background:#fff;color:#3f3f46;border-radius:6px;padding:6px 12px;font-size:12px;font-weight:500;cursor:pointer;font-family:inherit;transition:background .12s,border-color .12s}',
    '.ea-btn:hover{background:#f4f4f5}',
    '.ea-btn:disabled{opacity:.6;cursor:wait}',
    '.ea-btn.primary{background:#18181b;border-color:#18181b;color:#fff}',
    '.ea-btn.primary:hover{background:#27272a}',
    '.ea-btn.danger{border-color:#fecdd3;color:#e11d48;background:#fff}',
    '.ea-btn.danger:hover{background:#fff1f2}',
    '.ea-btn.xs{padding:4px 10px;font-size:11px}',
    '.ea-btn.ghost{border-color:transparent;background:transparent;color:#71717a;padding:4px 8px}',
    '.ea-btn.ghost:hover{color:#18181b;background:#f4f4f5}',
    '.ea-card{background:#fff;border:1px solid #e4e4e7;border-radius:8px;overflow:hidden}',
    '.ea-row{padding:12px 20px;display:flex;align-items:center;justify-content:space-between;gap:16px;border-bottom:1px solid #f4f4f5;transition:background .12s}',
    '.ea-row:last-child{border-bottom:none}',
    '.ea-row:hover{background:rgba(244,244,245,.6)}',
    '.ea-row-main{display:flex;align-items:center;gap:12px;min-width:0;flex:1}',
    '.ea-row-btn{display:flex;align-items:center;gap:12px;min-width:0;flex:1;background:none;border:none;padding:0;text-align:left;cursor:pointer;font-family:inherit;color:inherit}',
    '.ea-row-btn:hover .ea-row-title{text-decoration:underline}',
    '.ea-thumb{width:48px;height:48px;border-radius:6px;overflow:hidden;border:1px solid #e4e4e7;background:#f4f4f5;flex-shrink:0;display:flex;align-items:center;justify-content:center}',
    '.ea-thumb img{width:100%;height:100%;object-fit:cover;display:block}',
    '.ea-row-text{min-width:0;flex:1;display:flex;flex-direction:column;gap:4px}',
    '.ea-row-title{font-size:12px;font-weight:500;color:#18181b;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.ea-row-meta{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:11px;color:#a1a1aa}',
    '.ea-row-actions{display:flex;align-items:center;gap:8px;flex-shrink:0}',
    '.ea-race-row{padding:11px 18px;gap:14px}',
    '.ea-race-row .ea-row-text{gap:5px}',
    '.ea-race-row .ea-row-title{font-size:13px;font-weight:500;color:#18181b;letter-spacing:-0.01em}',
    '.ea-race-sub{display:flex;align-items:center;gap:6px;min-width:0;font-size:11px;color:#71717a;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.ea-race-sep{color:#d4d4d8;user-select:none;flex-shrink:0}',
    '.ea-race-dot{width:6px;height:6px;border-radius:999px;flex-shrink:0;display:inline-block}',
    '.ea-race-stats{display:flex;align-items:center;gap:14px;flex-shrink:0;padding-left:8px}',
    '.ea-race-stat{width:58px;text-align:right;display:flex;flex-direction:column;gap:2px}',
    '.ea-race-stat-val{font-size:12px;font-weight:600;color:#18181b;line-height:1.2}',
    '.ea-race-stat-val.muted{font-weight:400;color:#d4d4d8}',
    '.ea-race-stat-val.win{color:#059669}',
    '.ea-race-stat-lbl{font-size:10px;color:#a1a1aa;line-height:1}',
    '.ea-race-actions{display:flex;align-items:center;justify-content:flex-end;gap:4px;min-width:76px;flex-shrink:0}',
    '.ea-race-del{opacity:.28;transition:opacity .12s}',
    '.ea-race-row:hover .ea-race-del,.ea-race-del:focus{opacity:1}',
    '.ea-tag{display:inline-flex;align-items:center;gap:3px;padding:1px 6px;border-radius:4px;font-size:10px;font-weight:500;background:#f4f4f5;color:#52525b}',
    '.ea-tag.sub{background:#eef2ff;color:#4338ca}',
    '.ea-tag.ok{background:#ecfdf5;color:#047857}',
    '.ea-tag.warn{background:#fffbeb;color:#b45309}',
    '.ea-tag.err{background:#fff1f2;color:#e11d48}',
    '.ea-price{color:#e11d48;font-weight:500}',
    '.ea-empty{padding:36px 20px;text-align:center;color:#a1a1aa;font-size:12px}',
    '.ea-inline-input{border:1px solid transparent;background:transparent;border-radius:4px;padding:2px 6px;font-size:11px;color:#52525b;outline:none;font-family:inherit}',
    '.ea-inline-input:hover{border-color:#e4e4e7}',
    '.ea-inline-input:focus{border-color:#18181b;background:#fff;color:#18181b}',
    '.ea-chk{width:14px;height:14px;accent-color:#18181b;cursor:pointer;flex-shrink:0}',
    '.ea-pdp-top{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;border-bottom:1px solid #e4e4e7;padding-bottom:12px}',
    '.ea-pdp-card{background:#fff;border:1px solid #e4e4e7;border-radius:12px;padding:24px;display:grid;grid-template-columns:5fr 7fr;gap:32px}',
    '@media (max-width:860px){.ea-pdp-card{grid-template-columns:1fr}}',
    '.ea-hero-box{position:relative;width:100%;aspect-ratio:1/1;border-radius:12px;border:1px solid #e4e4e7;background:#fafafa;overflow:hidden;display:flex;align-items:center;justify-content:center}',
    '.ea-hero-box img{width:100%;height:100%;object-fit:contain;display:block}',
    '.ea-hero-nav{position:absolute;top:50%;transform:translateY(-50%);width:32px;height:32px;border-radius:999px;border:none;background:rgba(24,24,27,.45);color:#fff;display:flex;align-items:center;justify-content:center;cursor:pointer;opacity:0;transition:opacity .15s}',
    '.ea-hero-box:hover .ea-hero-nav{opacity:1}',
    '.ea-hero-nav:hover{background:rgba(24,24,27,.75)}',
    '.ea-hero-nav.prev{left:10px}.ea-hero-nav.next{right:10px}',
    '.ea-hero-badge{position:absolute;left:10px;bottom:10px;padding:2px 8px;border-radius:4px;background:rgba(24,24,27,.78);color:#fff;font-size:10px;font-weight:500}',
    '.ea-strip{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px}',
    '.ea-mini{position:relative;width:56px;height:56px;border-radius:6px;border:1px solid #e4e4e7;overflow:hidden;cursor:pointer;background:#fafafa}',
    '.ea-mini.active{border-color:#18181b;box-shadow:0 0 0 2px #18181b}',
    '.ea-mini img,.ea-det-img img{width:100%;height:100%;object-fit:cover;display:block}',
    '.ea-mini-del{position:absolute;top:2px;right:2px;width:16px;height:16px;border-radius:4px;border:none;background:rgba(255,255,255,.92);color:#e11d48;font-size:12px;line-height:1;cursor:pointer;display:none;align-items:center;justify-content:center}',
    '.ea-mini:hover .ea-mini-del,.ea-det-img:hover .ea-mini-del,.ea-viral-slot:hover .ea-mini-del{display:flex}',
    '.ea-add-slot{width:56px;height:56px;border-radius:6px;border:1px dashed #d4d4d8;background:transparent;color:#a1a1aa;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;cursor:pointer;font-size:10px;font-family:inherit}',
    '.ea-add-slot:hover{border-color:#71717a;color:#3f3f46}',
    '.ea-add-slot.lg{width:96px;height:96px;border-radius:8px;gap:4px}',
    '.ea-add-slot.xl{width:160px;height:160px;border-radius:8px;gap:6px;font-size:11px}',
    '.ea-det-img{position:relative;width:96px;height:96px;border-radius:8px;border:1px solid #e4e4e7;overflow:hidden;background:#fafafa}',
    '.ea-det-lbl{position:absolute;top:4px;right:4px;padding:1px 6px;border-radius:4px;background:rgba(24,24,27,.82);color:#fff;font-size:10px}',
    '.ea-pdp-title{width:100%;padding:4px 48px 4px 8px;margin-left:-8px;border-radius:6px;border:1px solid transparent;background:transparent;font-size:15px;font-weight:600;color:#18181b;line-height:1.4;resize:none;outline:none;font-family:inherit}',
    '.ea-pdp-title:hover{border-color:#e4e4e7}',
    '.ea-pdp-title:focus{border-color:#18181b;background:#fff}',
    '.ea-price-bar{padding:10px 14px;border-radius:8px;background:#fafafa;border:1px solid #f4f4f5;display:flex;align-items:baseline;justify-content:space-between;gap:12px}',
    '.ea-price-big{font-size:22px;font-weight:700;color:#e11d48;letter-spacing:-.02em}',
    '.ea-sku-chips{display:flex;flex-wrap:wrap;gap:8px}',
    '.ea-sku-chip{display:inline-flex;align-items:center;gap:8px;padding:4px 12px 4px 6px;border-radius:6px;border:1px solid #e4e4e7;background:#fff;color:#3f3f46;font-size:12px;font-weight:500;cursor:pointer;font-family:inherit}',
    '.ea-sku-chip:hover{border-color:#a1a1aa}',
    '.ea-sku-chip.active{border-color:#f43f5e;background:rgba(255,241,242,.55);color:#be123c;box-shadow:0 0 0 1px rgba(244,63,94,.2)}',
    '.ea-sku-chip-img{width:20px;height:20px;border-radius:4px;overflow:hidden;border:1px solid #e4e4e7;flex-shrink:0}',
    '.ea-sku-chip-img img{width:100%;height:100%;object-fit:cover;display:block}',
    '.ea-spec-list{border:1px solid #e4e4e7;border-radius:8px;overflow:hidden;background:#fff}',
    '.ea-spec-row{padding:8px 12px;display:flex;align-items:center;justify-content:space-between;gap:8px;border-bottom:1px solid #f4f4f5}',
    '.ea-spec-row:last-child{border-bottom:none}',
    '.ea-spec-row.active{background:#fafafa}',
    '.ea-spec-thumb{position:relative;width:32px;height:32px;border-radius:5px;border:1px solid #e4e4e7;overflow:hidden;background:#fafafa;cursor:zoom-in;padding:0;flex-shrink:0}',
    '.ea-spec-thumb img{width:100%;height:100%;object-fit:cover;display:block}',
    '.ea-subtabs{display:flex;align-items:center;justify-content:space-between;padding:0 24px;border-bottom:1px solid #e4e4e7;background:rgba(250,250,250,.7)}',
    '.ea-subtab{background:none;border:none;border-bottom:2px solid transparent;padding:13px 0;font-size:12px;font-weight:500;color:#71717a;cursor:pointer;font-family:inherit}',
    '.ea-subtab.active{color:#18181b;font-weight:600;border-bottom-color:#18181b}',
    '.ea-attr-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px}',
    '@media (max-width:760px){.ea-attr-grid{grid-template-columns:1fr}}',
    '.ea-attr-card{padding:12px;border-radius:8px;background:#fafafa;border:1px solid #e4e4e7}',
    '.ea-attr-card label{display:block;font-size:11px;color:#a1a1aa;margin-bottom:4px}',
    '.ea-attr-card input{width:100%;border:1px solid transparent;background:transparent;font-size:12px;font-weight:500;color:#18181b;padding:3px 6px;margin-left:-6px;border-radius:4px;outline:none;font-family:inherit}',
    '.ea-attr-card input:focus{background:#fff;border-color:#18181b}',
    '.ea-flash{box-shadow:0 0 0 2px #34d399 !important;border-color:#10b981 !important}',
    '.ea-viral-grid{display:grid;grid-template-columns:5fr 7fr;gap:24px;align-items:start}',
    '@media (max-width:760px){.ea-viral-grid{grid-template-columns:1fr}}',
    '.ea-viral-slot{position:relative;width:180px;height:180px;border-radius:8px;border:1px solid #e4e4e7;overflow:hidden;background:#fafafa}',
    '.ea-viral-slot img{width:100%;height:100%;object-fit:cover;display:block}',
    '.ea-textarea{width:100%;border:1px solid #e4e4e7;border-radius:6px;padding:8px 10px;font-size:12px;line-height:1.6;color:#27272a;font-family:inherit;outline:none;resize:vertical;background:#fff}',
    '.ea-textarea:focus{border-color:#18181b}',
    '.ea-backdrop{position:fixed;inset:0;z-index:50;background:rgba(15,23,42,.36);backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;padding:24px}',
    '.ea-backdrop.top{align-items:flex-start;padding-top:10vh}',
    '.ea-modal{width:100%;max-width:min(880px,94vw);background:#fff;border:1px solid rgba(24,24,27,.10);border-radius:16px;box-shadow:0 24px 64px -12px rgba(15,23,42,.22),0 4px 16px rgba(15,23,42,.06);overflow:hidden;max-height:90vh;display:flex;flex-direction:column;font-size:13px}',
    '.ea-modal.wide{max-width:min(960px,94vw);height:88vh}',
    '.ea-modal.sm{max-width:min(500px,92vw)}',
    '.ea-modal-head{padding:18px 24px;border-bottom:1px solid #f4f4f5;background:#fff;display:flex;align-items:center;justify-content:space-between;gap:14px;flex-shrink:0}',
    '.ea-modal-title{font-size:15px;font-weight:600;color:#18181b;letter-spacing:-.01em;white-space:nowrap}',
    '.ea-modal-body{padding:20px 24px 24px;overflow-y:auto;display:flex;flex-direction:column;gap:16px}',
    '.ea-meta-strip{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;font-size:12px;color:#71717a}',
    '.ea-meta-pills{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}',
    '.ea-meta-cmd{font-size:11px;color:#71717a;background:#f4f4f5;padding:2px 7px;border-radius:5px}',
    '.ea-meta-skill{font-size:12px;color:#52525b}',
    '.ea-meta-link{border:none;background:none;padding:2px 0;font-size:12px;color:#71717a;cursor:pointer;font-family:inherit;transition:color .12s}',
    '.ea-meta-link:hover{color:#18181b;text-decoration:underline}',
    '.ea-mem-row{display:flex;align-items:center;gap:8px;flex-wrap:nowrap;overflow-x:auto;scrollbar-width:none}',
    '.ea-mem-row::-webkit-scrollbar{display:none}',
    '.ea-mem-pill{display:inline-flex;align-items:center;gap:6px;max-width:270px;padding:4px 10px;border-radius:999px;border:1px solid #e4e4e7;background:#fafafa;color:#52525b;font-size:12px;line-height:1.3;flex-shrink:0}',
    '.ea-mem-pill span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.ea-mem-pill.viral{border-color:#d1fae5;background:#f0fdf4;color:#047857}',
    '.ea-mem-pill.negative{border-color:#fef3c7;background:#fffbeb;color:#b45309}',
    '.ea-mem-pill button{border:none;background:none;padding:0 1px;cursor:pointer;color:inherit;opacity:.6;font-size:13px;line-height:1;flex-shrink:0}',
    '.ea-mem-pill button:hover{opacity:1}',
    '.ea-composer{position:relative;border:1px solid #d4d4d8;border-radius:16px;background:#fff;box-shadow:0 2px 10px rgba(15,23,42,.04);transition:border-color .16s,box-shadow .16s;display:flex;flex-direction:column}',
    '.ea-composer:focus-within{border-color:#18181b;box-shadow:0 0 0 3px rgba(24,24,27,.07),0 4px 16px rgba(15,23,42,.06)}',
    '.ea-composer-input{width:100%;border:none;background:transparent;padding:16px 18px 10px;font-size:14px;line-height:1.65;color:#18181b;font-family:inherit;outline:none;resize:none;min-height:68px;max-height:220px;overflow-y:auto}',
    '.ea-composer-input::placeholder{color:#a1a1aa}',
    '.ea-composer-bar{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 12px 12px 14px;flex-wrap:nowrap}',
    '.ea-composer-tools{display:flex;align-items:center;gap:6px;flex-wrap:nowrap;min-width:0;overflow-x:auto;scrollbar-width:none}',
    '.ea-composer-tools::-webkit-scrollbar{display:none}',
    '.ea-composer-select{border:1px solid #e4e4e7;background:#fafafa;border-radius:999px;padding:5px 10px;font-size:12px;font-weight:500;color:#3f3f46;outline:none;font-family:inherit;cursor:pointer;flex-shrink:0;max-width:160px;text-overflow:ellipsis;transition:border-color .12s,background .12s}',
    '.ea-composer-select:hover,.ea-composer-select:focus{border-color:#a1a1aa;background:#fff;color:#18181b}',
    '.ea-composer-pill{display:inline-flex;align-items:center;gap:6px;border:1px solid #e4e4e7;background:#fafafa;border-radius:999px;padding:5px 10px;font-size:12px;font-weight:500;color:#52525b;font-family:inherit;flex-shrink:0;white-space:nowrap}',
    '.ea-copy-pick-row{display:flex;flex-direction:column;gap:5px;padding:9px 12px;border-radius:10px;border:1px solid #e4e4e7;background:#fafafa}',
    '.ea-copy-pick-top{display:flex;align-items:center;gap:8px;min-width:0}',
    '.ea-copy-pick-label{font-size:12px;font-weight:500;color:#52525b;flex-shrink:0}',
    '.ea-copy-pick-select{flex:1;min-width:0;border:1px solid #e4e4e7;background:#fff;border-radius:8px;padding:5px 9px;font-size:12px;color:#18181b;font-family:inherit;outline:none;cursor:pointer}',
    '.ea-copy-pick-select:focus{border-color:#18181b}',
    '.ea-copy-pick-preview{font-size:11px;color:#71717a;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding-left:2px}',
    '.ea-cp-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:12px 16px;border-bottom:1px solid #f4f4f5;background:#fafafa}',
    '.ea-cp-pack{border-bottom:1px solid #f4f4f5}',
    '.ea-cp-pack:last-child{border-bottom:none}',
    '.ea-cp-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 16px;cursor:pointer;transition:background .12s}',
    '.ea-cp-head:hover{background:#fafafa}',
    '.ea-cp-detail{padding:12px 16px 16px;border-top:1px solid #f4f4f5;background:#fcfcfd;display:flex;flex-direction:column;gap:12px}',
    '.ea-cp-chain{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;padding:10px 12px;border:1px solid #ececef;border-radius:10px;background:#fff;font-size:12px}',
    '@media (max-width:760px){.ea-cp-chain{grid-template-columns:1fr}}',
    '.ea-cp-chain-sec{display:flex;flex-direction:column;gap:4px;min-width:0}',
    '.ea-cp-chain-hd{font-size:11px;font-weight:600;color:#71717a}',
    '.ea-cp-asset{border:1px solid #ececef;border-radius:10px;background:#fff;padding:10px 12px;display:flex;flex-direction:column;gap:8px}',
    '.ea-cp-asset-top{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}',
    '.ea-cp-field{width:100%;border:1px solid transparent;background:transparent;border-radius:6px;padding:3px 6px;font-size:13px;color:#18181b;font-family:inherit;outline:none;transition:border-color .12s,background .12s}',
    '.ea-cp-field:hover{border-color:#e4e4e7;background:#fafafa}',
    '.ea-cp-field:focus{border-color:#18181b;background:#fff}',
    '.ea-cp-field.sm{font-size:12px;color:#52525b}',
    '.ea-cp-field.ta{resize:vertical;min-height:46px;line-height:1.5}',
    '.ea-composer-right{display:flex;align-items:center;gap:8px;margin-left:auto;flex-shrink:0}',
    '.ea-composer-send{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:34px;padding:0 16px;border-radius:999px;border:none;background:#18181b;color:#fff;font-size:13px;font-weight:500;cursor:pointer;font-family:inherit;white-space:nowrap;transition:background .12s,transform .1s}',
    '.ea-composer-send:hover:not(:disabled){background:#27272a}',
    '.ea-composer-send:active:not(:disabled){transform:scale(.98)}',
    '.ea-composer-send:disabled{opacity:.5;cursor:not-allowed}',
    '.ea-prompt-summary{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:11px 14px;border-radius:10px;background:#fafafa;border:1px solid #f4f4f5;font-size:13px;color:#3f3f46}',
    '.ea-prompt-summary-txt{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;flex:1}',
    '.ea-exec-card{border:1px solid #e4e4e7;border-radius:12px;padding:16px 18px;background:#fff;display:flex;flex-direction:column;gap:14px}',
    '.ea-exec-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}',
    '.ea-exec-live{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:9px 12px;border-radius:8px;background:#fafafa;font-size:12px;color:#52525b}',
    '.ea-exec-live-msg{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;flex:1}',
    '.ea-live-rail{padding:10px 24px;border-bottom:1px solid #f4f4f5;background:#fafafa;display:flex;align-items:center;gap:16px;flex-wrap:wrap;flex-shrink:0;font-size:12px}',
    '.ea-live-step{display:inline-flex;align-items:center;gap:6px;color:#a1a1aa}',
    '.ea-live-step.done{color:#047857}',
    '.ea-live-step.active{color:#3730a3;font-weight:600}',
    '.ea-spot-list{display:flex;flex-direction:column;gap:2px;padding-top:4px}',
    '.ea-spot-hd{font-size:11px;font-weight:500;color:#a1a1aa;padding:0 10px 6px}',
    '.ea-spot-item{display:flex;align-items:center;justify-content:space-between;gap:12px;width:100%;border:none;background:transparent;padding:9px 12px;border-radius:10px;text-align:left;cursor:pointer;font-family:inherit;transition:background .12s}',
    '.ea-spot-item:hover{background:#f4f4f5}',
    '.ea-spot-item-l{display:flex;align-items:center;gap:10px;min-width:0}',
    '.ea-spot-verb{font-size:12px;font-weight:600;color:#18181b;padding:2px 8px;border-radius:6px;background:#f4f4f5;flex-shrink:0}',
    '.ea-spot-item:hover .ea-spot-verb{background:#e4e4e7}',
    '.ea-spot-desc{font-size:13px;color:#52525b;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.ea-spot-arrow{font-size:12px;color:#a1a1aa;flex-shrink:0}',
    '.ea-quota-grid{display:grid;grid-template-columns:1fr 1fr;gap:14px}',
    '@media(max-width:720px){.ea-quota-grid{grid-template-columns:1fr}}',
    '.ea-quota-field label{display:block;font-size:12px;font-weight:500;color:#52525b;margin-bottom:6px}',
    '.ea-quota-field .ea-input,.ea-quota-field .ea-select{width:100%;height:40px;padding:0 12px;font-size:13.5px;border-radius:10px;border:1px solid #e4e4e7;background-color:#fff;color:#18181b;box-sizing:border-box}',
    '.ea-quota-field .ea-select{padding-right:32px;background-position:right 11px center}',
    '.ea-session-shell{flex:1 1 auto;min-height:420px;display:flex;flex-direction:column;border-top:1px solid #e4e4e7;background:#fff;overflow:hidden}',
    '.ea-session-host{flex:1 1 auto;min-height:400px;height:100%;display:flex;flex-direction:column;overflow:hidden;position:relative}',
    '.ea-session-host > *{flex:1 1 auto;min-height:0;height:100%}',
    '.ea-chips{display:flex;flex-wrap:wrap;gap:6px}',
    '.ea-chip{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:5px;border:1px solid #e4e4e7;background:#fafafa;color:#3f3f46;font-size:11px}',
    '.ea-chip.viral{border-color:#a7f3d0;background:#ecfdf5;color:#065f46}',
    '.ea-chip.negative{border-color:#fde68a;background:#fffbeb;color:#92400e}',
    '.ea-chip button{border:none;background:none;padding:0;cursor:pointer;color:inherit;font-weight:700;line-height:1}',
    '.ea-steps{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px}',
    '@media (max-width:640px){.ea-steps{grid-template-columns:1fr 1fr}}',
    '.ea-step{padding:8px 10px;border-radius:8px;border:1px solid #f4f4f5;background:#fafafa;color:#71717a;display:flex;align-items:center;gap:8px;font-size:12px}',
    '.ea-step.done{border-color:#d1fae5;background:#ecfdf5;color:#047857}',
    '.ea-step.active{border-color:#c7d2fe;background:#eef2ff;color:#3730a3;font-weight:600}',
    '.ea-step-num{width:18px;height:18px;border-radius:999px;background:#e4e4e7;color:#52525b;font-size:11px;display:flex;align-items:center;justify-content:center;flex-shrink:0}',
    '.ea-step.done .ea-step-num{background:#059669;color:#fff}',
    '.ea-step.active .ea-step-num{background:#4f46e5;color:#fff}',
    '.ea-bot-fab{position:fixed;right:20px;bottom:20px;z-index:40;padding:8px 14px;border-radius:999px;background:#18181b;color:#fff;border:1px solid rgba(63,63,70,.6);font-size:12px;font-weight:500;box-shadow:0 10px 24px rgba(0,0,0,.22);display:inline-flex;align-items:center;gap:8px;cursor:pointer;font-family:inherit}',
    '.ea-bot-fab:hover{background:#27272a}',
    '.ea-kbd{font-size:10px;color:#d4d4d8;background:#27272a;border:1px solid #3f3f46;border-radius:4px;padding:1px 5px}',
    '.ea-toast{position:fixed;right:20px;bottom:76px;z-index:70;background:#18181b;color:#fff;font-size:12px;font-weight:500;padding:10px 14px;border-radius:8px;box-shadow:0 10px 24px rgba(0,0,0,.22);display:flex;align-items:center;gap:12px}',
    '.ea-toast-undo{border:none;background:rgba(255,255,255,.16);color:#fff;font-size:11px;font-weight:600;padding:3px 8px;border-radius:4px;cursor:pointer;font-family:inherit}',
    '.ea-box{border:1px solid #e4e4e7;border-radius:8px;padding:14px;background:#fff}',
    '.ea-box.soft{background:rgba(250,250,250,.7)}',
    '.ea-box.warn{border-color:#fde68a;background:#fffbeb;color:#92400e}',
    '.ea-sc-wall{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:14px}',
    '.ea-sc-card{background:#fff;border:1px solid #e4e4e7;border-radius:10px;overflow:hidden;display:flex;flex-direction:column;transition:border-color .12s,box-shadow .12s}',
    '.ea-sc-card:hover{border-color:#a1a1aa;box-shadow:0 4px 12px rgba(0,0,0,.04)}',
    '.ea-sc-cover{position:relative;aspect-ratio:3/4;background:#f4f4f5;overflow:hidden;cursor:zoom-in}',
    '.ea-sc-cover img{width:100%;height:100%;object-fit:cover;display:block}',
    '.ea-sc-badges{position:absolute;left:8px;top:8px;display:flex;gap:4px;flex-wrap:wrap;pointer-events:none}',
    '.ea-sc-ops{position:absolute;right:8px;top:8px;display:flex;gap:4px;opacity:0;transition:opacity .12s}',
    '.ea-sc-card:hover .ea-sc-ops,.ea-sc-card.editing .ea-sc-ops{opacity:1}',
    '.ea-sc-op-btn{width:24px;height:24px;border-radius:6px;border:none;background:rgba(24,24,27,.72);color:#fff;display:flex;align-items:center;justify-content:center;cursor:pointer;backdrop-filter:blur(4px)}',
    '.ea-sc-op-btn:hover{background:#18181b}',
    '.ea-sc-foot{padding:10px 12px;display:flex;flex-direction:column;gap:4px}',
    '.ea-sc-name{font-size:12px;font-weight:600;color:#18181b;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.ea-sc-sub{font-size:11px;color:#71717a;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.ea-sc-editor{padding:10px 12px;border-top:1px solid #f4f4f5;background:#fafafa;display:flex;flex-direction:column;gap:8px}',
    '.ea-case-wall{display:grid;grid-template-columns:repeat(auto-fill,minmax(204px,1fr));gap:20px}',
    '.ea-case-card{background:#fff;border:1px solid rgba(24,24,27,.06);border-radius:14px;overflow:hidden;display:flex;flex-direction:column;cursor:pointer;transition:transform .14s,box-shadow .14s,border-color .14s}',
    '.ea-case-card:hover{transform:translateY(-2px);border-color:#d4d4d8;box-shadow:0 10px 28px rgba(0,0,0,.07)}',
    '.ea-case-cover{position:relative;aspect-ratio:3/4;background:#f4f4f5;overflow:hidden}',
    '.ea-case-cover img,.ea-case-cover video{width:100%;height:100%;object-fit:cover;display:block}',
    '.ea-case-live-badge{position:absolute;left:10px;top:10px;z-index:3;display:inline-flex;align-items:center;gap:4px;padding:3px 8px;border-radius:999px;background:rgba(24,24,27,.56);color:#fff;font-size:10px;font-weight:600;letter-spacing:.04em;backdrop-filter:blur(6px);pointer-events:none}',
    '.ea-winner-pill{position:absolute;left:10px;bottom:10px;z-index:3;display:inline-flex;align-items:center;gap:4px;padding:3px 8px;border-radius:999px;background:rgba(16,185,129,.90);color:#fff;font-size:10px;font-weight:600;backdrop-filter:blur(6px);pointer-events:none}',
    '.ea-zen-wrap{max-width:780px;margin:12px auto 0;display:flex;flex-direction:column;gap:28px}',
    '.ea-zen-metrics{display:flex;align-items:baseline;justify-content:space-between;gap:16px;padding:8px 6px 4px;flex-wrap:wrap}',
    '.ea-zen-metric{display:flex;flex-direction:column;gap:4px;min-width:110px;border:none;background:transparent;padding:6px 8px;border-radius:10px;text-align:left;cursor:pointer;font-family:inherit;transition:background .14s}',
    '.ea-zen-metric:hover{background:#f4f4f5}',
    '.ea-zen-metric-lbl{font-size:12px;color:#71717a;font-weight:500;display:inline-flex;align-items:center;gap:3px}',
    '.ea-zen-metric:hover .ea-zen-metric-lbl{color:#18181b}',
    '.ea-zen-metric-lbl .ea-arr{opacity:0;transition:opacity .12s}',
    '.ea-proxy-mark{color:#a1a1aa;font-size:10px;line-height:1;margin-left:1px}',
    '.ea-zen-metric:hover .ea-zen-metric-lbl .ea-arr{opacity:.7}',
    '.ea-zen-hero-link{border:none;background:transparent;padding:0;text-align:left;cursor:pointer;font-family:inherit}',
    '.ea-zen-hero-link:hover .ea-zen-hero-title{text-decoration:underline;text-underline-offset:4px}',
    '.ea-zen-foot-links{display:flex;align-items:center;justify-content:center;gap:20px;padding-top:2px}',
    '.ea-zen-foot-link{border:none;background:transparent;padding:4px 2px;font-size:12px;color:#a1a1aa;cursor:pointer;font-family:inherit;transition:color .12s}',
    '.ea-zen-foot-link:hover{color:#18181b}',
    '.ea-zen-metric-val{font-size:32px;font-weight:700;color:#18181b;letter-spacing:-.03em;line-height:1.05}',
    '.ea-zen-metric-val.em{color:#059669}',
    '.ea-zen-metric.is-bad .ea-zen-metric-val{color:#dc2626}',
    '.ea-zen-metric-unit{font-size:12px;font-weight:500;color:#71717a;margin-left:2px}',
    '.ea-funnel-arrow{color:#d4d4d8;font-size:15px;align-self:center;user-select:none}',
    '.ea-funnel-diag{margin-top:6px;padding:0 14px;font-size:12px;color:#b91c1c;display:flex;align-items:center;gap:6px}',
    '.ea-funnel-diag.ok{color:#059669}',
    '.ea-funnel-ch{display:flex;align-items:center;gap:6px;padding:2px 6px 0}',
    '.ea-funnel-ch-btn{border:none;background:transparent;padding:2px 8px;border-radius:999px;font-size:11.5px;color:#a1a1aa;cursor:pointer;font-family:inherit;transition:background .12s,color .12s}',
    '.ea-funnel-ch-btn:hover{color:#18181b;background:#f4f4f5}',
    '.ea-funnel-ch-btn.active{color:#18181b;background:#f4f4f5;font-weight:600}',
    '.ea-zen-hero-head{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap}',
    '.ea-zen-hero-sub{border:none;background:transparent;padding:0;font-size:12px;color:#71717a;cursor:pointer;font-family:inherit}',
    '.ea-zen-hero-sub:hover{color:#18181b;text-decoration:underline}',
    '.ea-zen-thumb-box{position:relative;flex:0 0 calc((100% - 60px) / 7);width:calc((100% - 60px) / 7);aspect-ratio:3/4;border-radius:10px;overflow:hidden;background:#f4f4f5;border:1px solid rgba(24,24,27,.06);scroll-snap-align:start;cursor:pointer;transition:transform .12s}',
    '.ea-zen-thumb-box:hover{transform:translateY(-2px)}',
    '.ea-zen-thumb-box img{width:100%;height:100%;object-fit:cover;display:block}',
    '.ea-zen-thumb-cap{position:absolute;left:0;right:0;bottom:0;padding:20px 6px 6px;background:linear-gradient(to top,rgba(24,24,27,.78),rgba(24,24,27,0));color:#fff;font-size:11px;line-height:1.35;font-weight:500;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;opacity:0;transition:opacity .14s;pointer-events:none;word-break:break-all}',
    '.ea-zen-thumb-del{position:absolute;top:5px;right:5px;width:20px;height:20px;border:none;border-radius:999px;background:rgba(24,24,27,.62);color:#fff;font-size:13px;line-height:1;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;opacity:0;transition:opacity .12s,background .12s;padding:0;backdrop-filter:blur(4px)}',
    '.ea-zen-thumb-box:hover .ea-zen-thumb-cap{opacity:1}',
    '.ea-zen-thumb-box:hover .ea-zen-thumb-del,.ea-zen-thumb-del:focus{opacity:1}',
    '.ea-zen-thumb-del:hover{background:#dc2626}',
    '.ea-zen-metric-lbl{font-size:12px;color:#71717a;font-weight:500}',
    '.ea-zen-sep{width:1px;height:32px;background:#e4e4e7;align-self:center}',
    '.ea-zen-hero{background:#fff;border:1px solid rgba(24,24,27,.07);border-radius:18px;padding:22px 10px;box-shadow:0 4px 24px rgba(0,0,0,.03);display:flex;flex-direction:column;gap:16px}',
    '.ea-zen-hero-top{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap;padding:0 28px}',
    '.ea-zen-hero-title{font-size:17px;font-weight:600;color:#18181b;letter-spacing:-.01em}',
    '.ea-zen-thumbs-wrap{position:relative;display:flex;align-items:center;gap:6px}',
    '.ea-zen-thumbs{flex:1;min-width:0;display:flex;gap:10px;overflow-x:auto;scroll-behavior:smooth;scroll-snap-type:x proximity;scrollbar-width:none;padding:2px 0}',
    '.ea-zen-thumbs::-webkit-scrollbar{display:none}',
    '.ea-zen-arrow{width:22px;height:64px;padding:0;border:none;background:transparent;color:#a1a1aa;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;flex-shrink:0;transition:color .14s,transform .14s}',
    '.ea-zen-arrow:hover{color:#18181b;transform:scale(1.06)}',
    '.ea-zen-arrow.is-hidden{visibility:hidden;pointer-events:none}',
    '.ea-zen-thumb{flex:0 0 calc((100% - 60px) / 7);width:calc((100% - 60px) / 7);aspect-ratio:3/4;border-radius:10px;object-fit:cover;background:#f4f4f5;border:1px solid rgba(24,24,27,.06);scroll-snap-align:start;cursor:pointer;transition:transform .12s}',
    '.ea-zen-thumb:hover{transform:translateY(-2px)}',
    /* ── Unified Editorial Asset Studio (Light, Borderless, 5-Col Photo-First) ── */
    '.ea-studio{display:flex;flex-direction:column;gap:26px;padding-top:2px}',
    '.ea-studio-sec{display:flex;flex-direction:column;gap:12px}',
    '.ea-studio-div{height:1px;background:#f0f0f3;width:100%}',
    '.ea-studio-hd{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;min-height:30px}',
    '.ea-studio-hd-l{display:flex;align-items:center;gap:12px;flex-wrap:wrap;min-width:0}',
    '.ea-studio-hd-r{display:flex;align-items:center;gap:6px;flex-shrink:0}',
    '.ea-studio-title{font-size:15px;font-weight:600;color:#18181b;letter-spacing:-.01em;display:inline-flex;align-items:baseline;gap:6px}',
    '.ea-studio-cnt{font-size:12.5px;font-weight:500;color:#a1a1aa}',
    '.ea-studio-pills{display:inline-flex;align-items:center;gap:2px}',
    '.ea-studio-pill{border:none;background:transparent;padding:4px 9px;border-radius:999px;font-size:12px;font-weight:500;color:#71717a;cursor:pointer;font-family:inherit;transition:background .12s,color .12s}',
    '.ea-studio-pill:hover{color:#18181b;background:#f4f4f5}',
    '.ea-studio-pill.active{color:#18181b;background:#f4f4f5;font-weight:600}',
    /* Compact horizontal product chips */
    '.ea-prod-strip{display:flex;align-items:center;gap:10px;overflow-x:auto;scrollbar-width:none;padding:2px 0}',
    '.ea-prod-strip::-webkit-scrollbar{display:none}',
    '.ea-prod-chip{position:relative;display:inline-flex;align-items:center;gap:10px;padding:7px 12px 7px 7px;border-radius:12px;background:#fff;border:1px solid rgba(24,24,27,.08);cursor:pointer;flex-shrink:0;max-width:240px;transition:border-color .14s,box-shadow .14s,transform .14s}',
    '.ea-prod-chip:hover{border-color:rgba(24,24,27,.22);box-shadow:0 4px 14px rgba(0,0,0,.05);transform:translateY(-1px)}',
    '.ea-prod-chip-img{width:42px;height:42px;border-radius:8px;object-fit:cover;background:#f4f4f5;flex-shrink:0}',
    '.ea-prod-chip-info{min-width:0;display:flex;flex-direction:column;gap:2px}',
    '.ea-prod-chip-name{font-size:12.5px;font-weight:600;color:#18181b;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:148px}',
    '.ea-prod-chip-meta{font-size:11px;color:#71717a;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.ea-prod-chip-acts{display:none;align-items:center;gap:4px;margin-left:2px}',
    '.ea-prod-chip:hover .ea-prod-chip-acts{display:inline-flex}',
    '.ea-prod-chip-act{border:none;background:#18181b;color:#fff;font-size:10.5px;font-weight:500;padding:3px 7px;border-radius:999px;cursor:pointer;font-family:inherit;white-space:nowrap}',
    '.ea-prod-chip-act:hover{background:#27272a}',
    '.ea-prod-chip-del{border:none;background:transparent;color:#a1a1aa;width:20px;height:20px;border-radius:999px;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;padding:0}',
    '.ea-prod-chip-del:hover{background:#fee2e2;color:#dc2626}',
    /* Unified 5-column photo-first gallery (Cases + Media) */
    '.ea-gal-grid{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:14px}',
    '@media (max-width:960px){.ea-gal-grid{grid-template-columns:repeat(4,minmax(0,1fr))}}',
    '@media (max-width:680px){.ea-gal-grid{grid-template-columns:repeat(3,minmax(0,1fr))}}',
    '.ea-gal-card{display:flex;flex-direction:column;gap:6px;cursor:pointer;min-width:0}',
    '.ea-gal-media{position:relative;aspect-ratio:3/4;border-radius:12px;overflow:hidden;background:#f4f4f5;transition:transform .16s ease,box-shadow .16s ease}',
    '.ea-gal-card:hover .ea-gal-media{transform:translateY(-2px);box-shadow:0 8px 22px rgba(0,0,0,.09)}',
    '.ea-gal-card.is-sel .ea-gal-media{box-shadow:0 0 0 2.5px #18181b}',
    '.ea-gal-media img,.ea-gal-media video{width:100%;height:100%;object-fit:cover;display:block}',
    '.ea-gal-hover{position:absolute;inset:0;background:linear-gradient(180deg,rgba(0,0,0,.18) 0%,rgba(0,0,0,0) 35%,rgba(0,0,0,0) 58%,rgba(0,0,0,.48) 100%);opacity:0;transition:opacity .15s;display:flex;align-items:flex-end;justify-content:center;padding:10px;pointer-events:none}',
    '.ea-gal-card:hover .ea-gal-hover{opacity:1}',
    '.ea-gal-cta{pointer-events:auto;border:none;border-radius:999px;padding:5px 14px;font-size:11.5px;font-weight:600;background:rgba(255,255,255,.94);color:#18181b;cursor:pointer;font-family:inherit;box-shadow:0 2px 8px rgba(0,0,0,.16);transition:transform .12s,background .12s}',
    '.ea-gal-cta:hover{background:#fff;transform:scale(1.03)}',
    '.ea-gal-del{position:absolute;top:8px;right:8px;width:24px;height:24px;border-radius:999px;border:none;background:rgba(24,24,27,.55);color:#fff;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;opacity:0;transition:opacity .14s,background .14s;backdrop-filter:blur(6px);z-index:2}',
    '.ea-gal-card:hover .ea-gal-del{opacity:1}',
    '.ea-gal-del:hover{background:#dc2626}',
    '.ea-gal-title-row{display:flex;align-items:center;gap:5px;padding:0 2px;min-width:0}',
    '.ea-gal-title{font-size:12px;font-weight:500;color:#3f3f46;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1;min-width:0}',
    '.ea-gal-card:hover .ea-gal-title{color:#18181b}',
    '.ea-case-add-bar{display:flex;align-items:center;gap:8px;padding:8px 10px;border-radius:12px;background:#fff;border:1px solid #e4e4e7;box-shadow:0 2px 10px rgba(0,0,0,.03)}',
    '.ea-zen-pulse{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 14px;border-radius:12px;background:#fafafa;border:1px solid #f0f0f3;font-size:12px;color:#52525b}',
    '.ea-ap-pill{display:inline-flex;align-items:center;gap:7px;padding:4px 10px;border-radius:999px;border:1px solid #e4e4e7;background:#fff;color:#18181b;font-size:11.5px;font-weight:500;cursor:pointer;font-family:inherit;transition:background .12s,border-color .12s}',
    '.ea-ap-pill:hover{background:#fafafa;border-color:#d4d4d8}',
    '.ea-ap-pill.on{border-color:#d1fae5;background:#f0fdf4;color:#065f46}',
    '.ea-ap-pill .ea-ap-dot{width:7px;height:7px;border-radius:999px;background:#a1a1aa;box-shadow:none}',
    '.ea-ap-pill.on .ea-ap-dot{background:#10b981;box-shadow:0 0 0 3px rgba(16,185,129,.22)}',
    '.ea-nav-inline{display:inline-flex;align-items:center;gap:4px}',
    '.ea-nav-link{border:none;background:transparent;padding:6px 12px;border-radius:8px;font-size:13px;font-weight:500;color:#71717a;cursor:pointer;font-family:inherit;transition:color .12s,background .12s}',
    '.ea-nav-link:hover{color:#18181b;background:#f4f4f5}',
    '.ea-nav-link.active{color:#18181b;font-weight:600;background:#f4f4f5}',
    '.ea-tier-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}',
    '@media (max-width:640px){.ea-tier-grid{grid-template-columns:1fr}}',
    '.ea-tier-card{padding:16px;border-radius:12px;border:1.5px solid #e4e4e7;background:#fff;text-align:left;cursor:pointer;font-family:inherit;transition:border-color .12s,background .12s}',
    '.ea-tier-card:hover{border-color:#a1a1aa}',
    '.ea-tier-card.active{border-color:#18181b;background:#fafafa}',
    '.ea-cmd-bar{display:flex;align-items:center;gap:8px;padding:7px 8px 7px 16px;border-radius:14px;background:#fff;border:1px solid rgba(24,24,27,.10);box-shadow:0 2px 12px rgba(0,0,0,.03)}',
    '.ea-cmd-bar:focus-within{border-color:#18181b}',
    '.ea-cmd-input{flex:1;min-width:0;border:none;outline:none;background:transparent;font-size:13.5px;color:#18181b;font-family:inherit;height:34px}',
    '.ea-cmd-input::placeholder{color:#a1a1aa}',
    /* ── Global Instant Tooltip (transparent, zero box background) ── */
    '.ea-gtip{position:fixed;z-index:9999;pointer-events:none;background:transparent;color:#52525b;font-size:11.5px;font-weight:400;line-height:1.35;padding:2px 4px;max-width:260px;text-shadow:0 1px 4px rgba(255,255,255,.96),0 0 8px rgba(255,255,255,.92);opacity:0;transform:translateY(2px);transition:opacity .1s ease,transform .1s ease;white-space:normal;word-break:break-word}',
    '.ea-gtip.show{opacity:1;transform:translateY(0)}',
    /* ── DeepSeek Harness-Style Multimodal Composer ── */
    '.ea-dsh-wrap{position:relative}',
    '.ea-dsh-box{background:#fff;border:1px solid #e4e4e7;border-radius:20px;padding:12px 13px 10px 16px;min-height:112px;box-shadow:0 2px 12px rgba(0,0,0,.025);transition:border-color .15s,box-shadow .15s;display:flex;flex-direction:column;justify-content:space-between;gap:6px}',
    '.ea-dsh-box:focus-within{border-color:#d4d4d8;box-shadow:0 4px 20px rgba(0,0,0,.05)}',
    '.ea-dsh-chips{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
    '.ea-dsh-chip{display:inline-flex;align-items:center;gap:6px;padding:2px 8px 2px 3px;border-radius:9px;background:#f4f4f5;border:1px solid rgba(24,24,27,.07);font-size:11.5px;color:#18181b;max-width:210px;cursor:pointer;font-family:inherit;transition:background .12s,border-color .12s}',
    '.ea-dsh-chip:hover,.ea-dsh-chip.active{background:#ececef;border-color:rgba(24,24,27,.18)}',
    '.ea-dsh-chip img{width:20px;height:20px;border-radius:5px;object-fit:cover;flex-shrink:0}',
    '.ea-dsh-chip-role{font-size:10px;font-weight:600;color:#059669;flex-shrink:0}',
    '.ea-dsh-chip-name{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}',
    '.ea-dsh-chip-swap{font-size:10px;color:#71717a;flex-shrink:0;margin-left:1px}',
    '.ea-dsh-chip-x{border:none;background:transparent;color:#71717a;cursor:pointer;padding:0 2px;font-size:12px;line-height:1}',
    '.ea-dsh-chip-x:hover{color:#dc2626}',
    '.ea-dsh-ta{width:100%;min-height:46px;max-height:140px;border:none;outline:none;resize:none;background:transparent;font-size:13.5px;line-height:1.5;color:#18181b;font-family:inherit;padding:0}',
    '.ea-dsh-ta.compact{min-height:24px}',
    '.ea-dsh-ta.is-cmd{color:#2563eb;font-weight:500}',
    '.ea-dsh-ta::placeholder{color:#a1a1aa}',
    '.ea-dsh-foot{display:flex;align-items:center;justify-content:space-between;gap:10px}',
    '.ea-dsh-foot-l,.ea-dsh-foot-r{display:flex;align-items:center;gap:6px;position:relative}',
    '.ea-dsh-plus{width:32px;height:32px;border-radius:999px;border:1px solid transparent;background:#f4f4f5;color:#27272a;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;font-size:18px;font-weight:400;line-height:1;transition:color .12s,border-color .12s}',
    '.ea-dsh-plus:hover{background:#f4f4f5;color:#27272a}',
    '.ea-dsh-plus.open{background:#eff6ff;color:#2563eb;border-color:#bfdbfe}',
    '.ea-dsh-plus-hint{font-size:11.5px;color:#71717a;margin-left:2px;white-space:nowrap}',
    '.ea-dsh-pal{position:absolute;bottom:calc(100% + 10px);left:0;right:0;z-index:42;background:#fff;border:1px solid #e4e4e7;border-radius:14px;box-shadow:0 12px 34px rgba(15,23,42,.10);padding:6px 6px 8px;max-height:320px;overflow-y:auto;display:flex;flex-direction:column;gap:1px;scrollbar-width:thin;scrollbar-color:rgba(24,24,27,.14) transparent}',
    '.ea-dsh-pal::-webkit-scrollbar{width:4px}',
    '.ea-dsh-pal::-webkit-scrollbar-track{background:transparent}',
    '.ea-dsh-pal::-webkit-scrollbar-thumb{background:rgba(24,24,27,.14);border-radius:999px}',
    '.ea-dsh-pal::-webkit-scrollbar-thumb:hover{background:rgba(24,24,27,.26)}',
    '.ea-dsh-pal-sec{font-size:11px;font-weight:400;color:#a1a1aa;padding:6px 10px 3px}',
    '.ea-dsh-pal-row{display:flex;align-items:center;justify-content:space-between;gap:12px;width:100%;border:none;background:transparent;padding:7px 10px;border-radius:8px;cursor:pointer;font-family:inherit;text-align:left;transition:background .1s}',
    '.ea-dsh-pal-row:hover{background:#f4f4f5}',
    '.ea-dsh-pal-l{display:inline-flex;align-items:center;gap:8px;min-width:0}',
    '.ea-dsh-pal-ic{width:15px;height:15px;color:#52525b;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0}',
    '.ea-dsh-pal-name{font-size:12.5px;font-weight:400;color:#18181b}',
    '.ea-dsh-pal-slug{font-size:12px;color:#a1a1aa;font-weight:400}',
    '.ea-dsh-pal-desc{font-size:11.5px;color:#a1a1aa;font-weight:400;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.ea-dsh-trigger{display:inline-flex;align-items:center;gap:5px;border:none;background:transparent;padding:5px 9px;border-radius:9px;font-size:12.5px;font-weight:500;color:#3f3f46;cursor:pointer;font-family:inherit;transition:background .12s,color .12s;white-space:nowrap}',
    '.ea-dsh-trigger:hover,.ea-dsh-trigger.open{background:#f4f4f5;color:#18181b}',
    '.ea-dsh-trigger.muted{color:#52525b;font-weight:400}',
    '.ea-dsh-send{width:32px;height:32px;border-radius:999px;border:none;background:#bfdbfe;color:#fff;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;transition:background .14s,transform .12s;flex-shrink:0}',
    '.ea-dsh-send.ready{background:#3b82f6}',
    '.ea-dsh-send.ready:hover{background:#2563eb;transform:translateY(-1px)}',
    '.ea-dsh-send:disabled{opacity:.65;cursor:not-allowed;transform:none}',
    '.ea-dsh-pop{position:absolute;bottom:calc(100% + 10px);left:0;z-index:40;background:#fff;border:1px solid #e4e4e7;border-radius:16px;box-shadow:0 14px 38px rgba(15,23,42,.13);padding:12px;width:min(540px,92vw);display:flex;flex-direction:column;gap:12px}',
    '.ea-dsh-menu{position:absolute;bottom:calc(100% + 8px);left:0;z-index:42;background:#fff;border:1px solid #e4e4e7;border-radius:12px;box-shadow:0 12px 30px rgba(15,23,42,.12);padding:5px;min-width:190px;display:flex;flex-direction:column;gap:2px}',
    '.ea-dsh-menu.right{left:auto;right:0;min-width:236px}',
    '.ea-dsh-menu-item{display:flex;align-items:center;justify-content:space-between;gap:10px;border:none;background:transparent;padding:7px 10px;border-radius:8px;font-size:12.5px;color:#27272a;cursor:pointer;font-family:inherit;text-align:left;width:100%}',
    '.ea-dsh-menu-item:hover{background:#f4f4f5}',
    '.ea-dsh-menu-item.active{background:#f4f4f5;color:#18181b;font-weight:600}',
    '.ea-dsh-pick-strip{display:flex;gap:8px;overflow-x:auto;padding-bottom:2px;scrollbar-width:thin}',
    '.ea-dsh-pick-item{position:relative;width:58px;flex-shrink:0;display:flex;flex-direction:column;gap:3px;cursor:pointer;border:none;background:transparent;padding:0;text-align:left;font-family:inherit}',
    '.ea-dsh-pick-thumb{width:58px;height:74px;border-radius:9px;object-fit:cover;background:#f4f4f5;border:1.5px solid transparent;display:block;transition:border-color .12s}',
    '.ea-dsh-pick-item.active .ea-dsh-pick-thumb{border-color:#18181b}',
    '.ea-dsh-pick-chk{position:absolute;top:4px;right:4px;width:16px;height:16px;border-radius:999px;background:#18181b;color:#fff;font-size:10px;font-weight:700;display:inline-flex;align-items:center;justify-content:center;pointer-events:none;box-shadow:0 1px 4px rgba(0,0,0,.22)}',
    '.ea-dsh-case-grp{display:flex;flex-direction:column;gap:6px;padding-bottom:8px;border-bottom:1px solid #f4f4f5}',
    '.ea-dsh-case-grp:last-child{border-bottom:none;padding-bottom:0}',
    '.ea-dsh-case-grp-hd{display:flex;align-items:center;justify-content:space-between;gap:8px}',
    '.ea-dsh-case-chk{display:inline-flex;align-items:center;gap:6px;border:none;background:transparent;padding:2px 4px;border-radius:6px;font-size:11.5px;font-weight:500;color:#27272a;cursor:pointer;font-family:inherit;max-width:85%;text-align:left}',
    '.ea-dsh-case-chk:hover{background:#f4f4f5}',
    '.ea-dsh-case-box{width:14px;height:14px;border-radius:4px;border:1.5px solid #d4d4d8;background:#fff;color:#fff;font-size:9px;font-weight:700;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0}',
    '.ea-dsh-case-box.on{border-color:#18181b;background:#18181b}',
    '.ea-dsh-case-box.part{border-color:#18181b;background:#71717a}',
    '.ea-dsh-pick-lbl{font-size:10px;color:#52525b;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;width:58px}',
    '.ea-dsh-upload-tile{width:58px;height:74px;border-radius:9px;border:1.5px dashed #d4d4d8;background:#fafafa;color:#71717a;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:3px;cursor:pointer;flex-shrink:0;font-size:10.5px;font-family:inherit}',
    '.ea-dsh-upload-tile:hover{border-color:#18181b;color:#18181b;background:#f4f4f5}',
    '.ea-dsh-slash-pop{position:absolute;bottom:calc(100% + 8px);left:0;right:0;z-index:41;background:#fff;border:1px solid #e4e4e7;border-radius:14px;box-shadow:0 12px 32px rgba(15,23,42,.12);padding:6px;max-height:240px;overflow-y:auto;display:flex;flex-direction:column;gap:2px}',
    '.ea-dash-kpi-lbl{font-size:12px;color:#71717a;font-weight:500}',
    '.ea-dash-kpi-val{font-size:26px;font-weight:700;color:#18181b;letter-spacing:-.02em;line-height:1.15}',
    '.ea-dash-kpi-val.em{color:#059669}',
    '.ea-dash-kpi-sub{font-size:11.5px;color:#a1a1aa}',
    '.ea-todo-card{background:#fff;border:1px solid rgba(24,24,27,.07);border-radius:14px;overflow:hidden}',
    '.ea-todo-hd{display:flex;align-items:center;justify-content:space-between;padding:14px 18px;border-bottom:1px solid #f4f4f5}',
    '.ea-todo-hd-title{font-size:14px;font-weight:600;color:#18181b}',
    '.ea-todo-row{display:flex;align-items:center;justify-content:space-between;gap:14px;padding:13px 18px;border-bottom:1px solid #f4f4f5;transition:background .12s}',
    '.ea-todo-row:last-child{border-bottom:none}',
    '.ea-todo-row:hover{background:#fafafa}',
    '.ea-todo-dot{width:8px;height:8px;border-radius:999px;flex-shrink:0;background:#18181b}',
    '.ea-todo-dot.ok{background:#10b981}',
    '.ea-todo-dot.warn{background:#f59e0b}',
    '.ea-todo-dot.err{background:#ef4444}',
    '.ea-todo-main{min-width:0;flex:1}',
    '.ea-todo-title{font-size:13.5px;font-weight:500;color:#18181b}',
    '.ea-todo-sub{font-size:12px;color:#71717a;margin-top:2px}',
    '.ea-float-dock{position:fixed;left:50%;bottom:22px;transform:translateX(-50%);z-index:45;display:inline-flex;align-items:center;flex-wrap:nowrap;white-space:nowrap;gap:6px;padding:7px 10px 7px 14px;border-radius:999px;background:rgba(24,24,27,.94);color:#fff;border:1px solid rgba(255,255,255,.12);box-shadow:0 16px 40px rgba(0,0,0,.28);backdrop-filter:blur(14px)}',
    '.ea-float-dock .ea-dock-btn{border:none;border-radius:999px;padding:6px 12px;font-size:12px;font-weight:500;background:rgba(255,255,255,.11);color:#f4f4f5;cursor:pointer;font-family:inherit;display:inline-flex;align-items:center;gap:4px;white-space:nowrap;flex-shrink:0;transition:background .12s}',
    '.ea-float-dock .ea-dock-btn:hover:not(:disabled){background:rgba(255,255,255,.20)}',
    '.ea-float-dock .ea-dock-btn:disabled{opacity:.38;cursor:not-allowed}',
    '.ea-float-dock .ea-dock-btn.primary{background:#fff;color:#18181b;font-weight:600}',
    '.ea-float-dock .ea-dock-btn.primary:hover:not(:disabled){background:#f4f4f5}',
    '.ea-float-dock .ea-dock-btn.danger{color:#fda4af}',
    '.ea-float-dock .ea-dock-btn.danger:hover:not(:disabled){background:rgba(225,29,72,.28);color:#fff}',
    '.ea-dock-more-wrap{position:relative;display:inline-flex;align-items:center}',
    '.ea-dock-pop{position:absolute;right:0;bottom:calc(100% + 10px);min-width:210px;padding:10px;border-radius:12px;background:rgba(24,24,27,.96);border:1px solid rgba(255,255,255,.14);box-shadow:0 16px 36px rgba(0,0,0,.32);backdrop-filter:blur(14px);display:flex;flex-direction:column;gap:8px}',
    '.ea-dock-pop .ea-dock-sel{width:100%;height:30px;border-radius:8px;border:1px solid rgba(255,255,255,.18);background:rgba(255,255,255,.10);color:#fff;font-size:12px;padding:0 8px;outline:none;font-family:inherit}',
    '.ea-dock-pop .ea-dock-sel option{color:#18181b;background:#fff}',
    '.ea-dock-pop-row{display:flex;gap:6px}',
    '.ea-dock-pop-row .ea-dock-btn{flex:1;justify-content:center;border-radius:8px}',
    '.ea-case-del{position:absolute;right:8px;top:8px;z-index:5;width:26px;height:26px;border-radius:999px;border:none;background:rgba(24,24,27,.62);color:#fff;display:flex;align-items:center;justify-content:center;cursor:pointer;opacity:0;transition:opacity .14s,background .14s;backdrop-filter:blur(4px)}',
    '.ea-case-card:hover .ea-case-del{opacity:1}',
    '.ea-case-del:hover{background:#dc2626}',
    '.ea-media-chk{position:absolute;left:8px;top:8px;z-index:6;width:24px;height:24px;border-radius:999px;border:1.5px solid rgba(255,255,255,.92);background:rgba(24,24,27,.55);color:#fff;font-size:12px;font-weight:700;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;opacity:0;transition:opacity .14s,background .14s}',
    '.ea-case-card:hover .ea-media-chk,.ea-media-chk.checked{opacity:1}',
    '.ea-gal-card:hover .ea-media-chk{opacity:1}',
    '.ea-media-chk.checked{border-color:#16a34a;background:#16a34a}',
    '.ea-rep-ref-tile.import-tile{border:1.5px dashed #d4d4d8;background:#fafafa;color:#71717a;display:inline-flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;font-size:11px;line-height:1.2}',
    '.ea-rep-ref-tile.import-tile:hover{border-color:#71717a;color:#18181b;background:#f4f4f5}',
    '.ea-rep-ref-wrap{position:relative;flex-shrink:0;display:inline-flex}',
    '.ea-rep-ref-del{position:absolute;top:2px;right:2px;z-index:3;width:16px;height:16px;border-radius:999px;border:none;background:rgba(24,24,27,.7);color:#fff;font-size:10px;line-height:1;display:flex;align-items:center;justify-content:center;cursor:pointer;opacity:0;transition:opacity .12s}',
    '.ea-rep-ref-wrap:hover .ea-rep-ref-del{opacity:1}',
    '.ea-rep-ref-del:hover{background:#dc2626}',
    '.ea-case-hover{position:absolute;inset:0;z-index:4;display:flex;align-items:center;justify-content:center;gap:8px;background:rgba(0,0,0,.18);opacity:0;transition:opacity .15s}',
    '.ea-case-card:hover .ea-case-hover{opacity:1}',
    '.ea-case-pill{border:none;border-radius:999px;padding:7px 14px;font-size:12px;font-weight:600;cursor:pointer;font-family:inherit;transition:transform .12s,opacity .12s;box-shadow:0 4px 12px rgba(0,0,0,.16)}',
    '.ea-case-pill:hover{transform:scale(1.04)}',
    '.ea-case-pill.detail{background:rgba(255,255,255,.94);color:#18181b}',
    '.ea-case-pill.rep{background:#18181b;color:#fff}',
    '.ea-case-foot{padding:9px 11px 11px;display:flex;flex-direction:column;gap:4px}',
    '.ea-case-chip-row{display:flex;align-items:center;gap:5px;flex-wrap:wrap}',
    '.ea-case-chip{display:inline-flex;align-items:center;padding:2px 6px;border-radius:5px;background:#f4f4f5;color:#71717a;font-size:10px;font-weight:500}',
    '.ea-plat-badge{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;flex-shrink:0}',
    '.ea-plat-badge svg{display:block;width:16px;height:16px}',
    '.ea-case-title{font-size:12.5px;font-weight:500;line-height:1.4;color:#18181b;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.ea-case-filter-tab{border:none;background:transparent;padding:5px 11px;border-radius:7px;font-size:12px;font-weight:500;color:#71717a;cursor:pointer;font-family:inherit;transition:background .12s,color .12s}',
    '.ea-case-filter-tab:hover{color:#18181b;background:#f4f4f5}',
    '.ea-case-filter-tab.active{background:#18181b;color:#fff;font-weight:600}',
    '.ea-cd-modal{width:min(980px,94vw);max-height:88vh;background:#fff;border-radius:16px;overflow:hidden;display:flex;flex-direction:column;box-shadow:0 24px 64px rgba(0,0,0,.22)}',
    '.ea-cd-hd{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:18px 22px;border-bottom:1px solid #f0f0f3}',
    '.ea-cd-hd-title{font-size:17px;font-weight:700;color:#18181b;line-height:1.35}',
    '.ea-cd-hd-sub{font-size:12px;color:#71717a;margin-top:3px}',
    '.ea-cd-rep-btn{border:none;border-radius:10px;padding:9px 20px;background:#ff2442;color:#fff;font-size:13px;font-weight:600;cursor:pointer;font-family:inherit;transition:background .12s}',
    '.ea-cd-rep-btn:hover{background:#e11d48}',
    '.ea-cd-body{display:grid;grid-template-columns:minmax(320px,47%) 1fr;flex:1;min-height:0;overflow:hidden}',
    '.ea-cd-left{position:relative;background:#fafafa;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:24px 44px;border-right:1px solid #f0f0f3;min-height:420px}',
    '.ea-cd-stage{position:relative;width:100%;max-width:340px;aspect-ratio:3/4;border-radius:12px;overflow:hidden;background:#e4e4e7;box-shadow:0 8px 24px rgba(0,0,0,.08)}',
    '.ea-cd-stage img,.ea-cd-stage video{width:100%;height:100%;object-fit:cover;display:block}',
    '.ea-cd-mode-seg{position:absolute;right:10px;top:10px;z-index:4;display:inline-flex;align-items:center;gap:2px;padding:2px;border-radius:999px;background:rgba(24,24,27,.58);backdrop-filter:blur(6px)}',
    '.ea-cd-mode-btn{border:none;border-radius:999px;padding:3px 9px;background:transparent;color:rgba(255,255,255,.8);font-size:10.5px;font-weight:600;cursor:pointer;font-family:inherit;transition:background .12s,color .12s}',
    '.ea-cd-mode-btn.active{background:#fff;color:#18181b}',
    '.ea-cd-arrow{position:absolute;top:50%;transform:translateY(-50%);width:34px;height:34px;border-radius:999px;border:none;background:rgba(24,24,27,.45);color:#fff;font-size:18px;display:flex;align-items:center;justify-content:center;cursor:pointer;transition:background .12s}',
    '.ea-cd-arrow:hover{background:rgba(24,24,27,.75)}',
    '.ea-cd-arrow.prev{left:14px}',
    '.ea-cd-arrow.next{right:14px}',
    '.ea-cd-dots{position:absolute;left:50%;bottom:12px;transform:translateX(-50%);display:flex;align-items:center;gap:6px;padding:4px 8px;border-radius:999px;background:rgba(255,255,255,.72);backdrop-filter:blur(4px)}',
    '.ea-cd-dot{width:6px;height:6px;border-radius:999px;border:none;padding:0;background:#a1a1aa;cursor:pointer;transition:width .15s,background .15s}',
    '.ea-cd-dot.active{width:18px;background:#18181b}',
    '.ea-cd-right{padding:22px 26px;overflow-y:auto;display:flex;flex-direction:column;gap:16px}',
    '.ea-cd-lbl{font-size:12px;color:#71717a;margin-bottom:6px}',
    '.ea-cd-text{font-size:14px;color:#18181b;line-height:1.7;white-space:pre-wrap;word-break:break-word}',
    '.ea-cd-collapse-btn{display:inline-flex;align-items:center;gap:6px;border:none;background:transparent;padding:4px 0;font-size:13px;font-weight:600;color:#27272a;cursor:pointer;font-family:inherit}',
    '.ea-cd-prompt-box{background:#f7f7f8;border:1px solid #f0f0f3;border-radius:10px;padding:12px 14px;font-size:12px;line-height:1.65;color:#3f3f46;white-space:pre-wrap}',
    '.ea-cd-thumbs{display:flex;gap:8px;flex-wrap:wrap}',
    '.ea-cd-thumb{width:68px;height:88px;border-radius:8px;overflow:hidden;border:2px solid transparent;padding:0;background:#f4f4f5;cursor:pointer;position:relative}',
    '.ea-cd-thumb.active{border-color:#ff2442}',
    '.ea-cd-thumb img{width:100%;height:100%;object-fit:cover;display:block}',
    '.ea-gen-sec{display:flex;flex-direction:column;gap:8px}',
    '.ea-gen-hd{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;font-weight:600;color:#27272a}',
    '.ea-gen-strip{display:flex;gap:8px;overflow-x:auto;padding:2px 2px 6px}',
    '.ea-gen-tile{position:relative;width:82px;height:106px;border-radius:8px;border:1.5px solid #e4e4e7;background:#fafafa;overflow:hidden;flex-shrink:0;cursor:pointer;padding:0;font-family:inherit;display:flex;flex-direction:column;align-items:center;justify-content:center;transition:border-color .12s,box-shadow .12s}',
    '.ea-gen-tile:hover{border-color:#a1a1aa}',
    '.ea-gen-tile.active{border-color:#18181b;box-shadow:0 0 0 2px rgba(24,24,27,.14)}',
    '.ea-gen-tile.upload{border-style:dashed;color:#71717a;gap:4px;font-size:11px}',
    '.ea-gen-tile.upload:hover{border-color:#18181b;color:#18181b;background:#f4f4f5}',
    '.ea-gen-tile img{width:100%;height:100%;object-fit:cover;display:block}',
    '.ea-gen-tile-lbl{position:absolute;left:0;right:0;bottom:0;padding:12px 5px 4px;background:linear-gradient(transparent,rgba(0,0,0,.78));color:#fff;font-size:10px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-align:left}',
    '.ea-gen-tile-tag{position:absolute;left:4px;top:4px;padding:1px 5px;border-radius:4px;background:rgba(16,185,129,.9);color:#fff;font-size:9px;font-weight:600}',
    '.ea-gen-topic{border:1px solid #e4e4e7;border-radius:10px;background:#fafafa;padding:12px 14px;display:flex;flex-direction:column;gap:8px}',
    '.ea-gen-title-inp{width:100%;border:1px solid transparent;border-radius:6px;background:transparent;padding:4px 6px;margin-left:-6px;font-size:13px;font-weight:600;color:#18181b;outline:none;font-family:inherit}',
    '.ea-gen-title-inp:hover{border-color:#e4e4e7;background:#fff}',
    '.ea-gen-title-inp:focus{border-color:#18181b;background:#fff}',
    '.ea-gen-foot{display:flex;align-items:center;justify-content:space-between;gap:10px;padding-top:4px}',
    '.ea-btn-red{background:#ff2442!important;border-color:#ff2442!important;color:#fff!important;font-weight:600}',
    '.ea-btn-red:hover{background:#e11d38!important;border-color:#e11d38!important}',
    '.ea-btn-red:disabled{opacity:.45;cursor:not-allowed}',
    '.ea-field-head{display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:4px}',
    '.ea-field-head label{font-size:11px;color:#71717a;margin:0}',
    '.ea-ai-mini-btn{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;padding:0;border-radius:6px;border:1px solid #e4e4e7;background:#fff;color:#71717a;cursor:pointer;transition:all .14s;flex-shrink:0}',
    '.ea-ai-mini-btn:hover:not(:disabled){border-color:#ff2442;background:#fff1f2;color:#ff2442}',
    '.ea-ai-mini-btn:disabled{opacity:.55;cursor:wait}',
    '.ea-ai-mini-btn svg{width:12px;height:12px}',
    '.ea-ai-flash{border-color:#ff2442!important;background:#fff1f2!important;transition:border-color .35s,background .35s}',
    '.ea-ai-input-wrap{position:relative;width:100%}',
    '.ea-ai-input-tools{position:absolute;right:8px;top:50%;transform:translateY(-50%);display:inline-flex;align-items:center;gap:6px;z-index:2}',
    '.ea-ai-input-tools.ta{top:auto;bottom:8px;transform:none}',
    '.ea-ai-char-cnt{font-size:12px;color:#71717a;font-variant-numeric:tabular-nums;user-select:none;pointer-events:none;line-height:1}',
    '.ea-ai-char-cnt.over{color:#dc2626;font-weight:600}',
    '.ea-ai-orb-btn{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;padding:0;border:none;border-radius:999px;background:linear-gradient(135deg,#6366f1 0%,#2563eb 52%,#06b6d4 100%);color:#fff;font-size:10px;font-weight:800;letter-spacing:-0.02em;cursor:pointer;box-shadow:0 2px 6px rgba(37,99,235,.28);transition:transform .14s,box-shadow .14s,opacity .14s;flex-shrink:0}',
    '.ea-ai-orb-btn:hover:not(:disabled){transform:scale(1.06);box-shadow:0 3px 10px rgba(37,99,235,.4)}',
    '.ea-ai-orb-btn:disabled{opacity:.6;cursor:wait}',
    '.ea-ai-orb-btn svg{width:12px;height:12px}',
    '.ea-cfg-grid{display:grid;grid-template-columns:1fr 1fr;gap:14px}',
    '@media(max-width:720px){.ea-cfg-grid{grid-template-columns:1fr}}',
    '.ea-cfg-sec{display:flex;flex-direction:column;gap:10px;padding:14px 16px;border:1px solid #ececef;border-radius:12px;background:#fafafa}',
    '.ea-cfg-sec-hd{display:flex;align-items:center;justify-content:space-between;gap:8px}',
    '.ea-cfg-sec-title{font-size:12.5px;font-weight:700;color:#18181b;letter-spacing:-0.01em}',
    '.ea-cfg-sec-sub{font-size:11px;color:#71717a}',
    '.ea-cfg-row{display:grid;grid-template-columns:1fr 1fr;gap:10px}',
    '.ea-cfg-row.three{grid-template-columns:1.5fr .75fr .75fr}',
    '.ea-cfg-nav-row{display:flex;align-items:center;gap:6px}',
    '.ea-cfg-nav-row .ea-input{flex:1;height:36px;padding:0 10px;font-size:13px;border-radius:8px}',
    '.ea-cfg-move-btn{width:28px;height:28px;border:1px solid #e4e4e7;border-radius:7px;background:#fff;color:#52525b;font-size:12px;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0}',
    '.ea-cfg-move-btn:hover:not(:disabled){border-color:#18181b;color:#18181b}',
    '.ea-cfg-move-btn:disabled{opacity:.35;cursor:not-allowed}',
    '.ea-cfg-summary{display:flex;flex-wrap:wrap;gap:8px 16px;padding:10px 12px;border-radius:10px;background:#f4f4f5;font-size:11.5px;color:#52525b}',
    '.ea-rep-check{position:absolute;top:4px;left:4px;z-index:5;width:20px;height:20px;border-radius:999px;border:1.5px solid rgba(255,255,255,.92);background:rgba(24,24,27,.55);color:#fff;font-size:11px;font-weight:700;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;padding:0;line-height:1}',
    '.ea-rep-check.checked{background:#16a34a;border-color:#fff}',
    '.ea-rep-thumb{position:relative;width:58px;height:74px;border-radius:8px;overflow:hidden;border:2px solid transparent;background:#f4f4f5;cursor:pointer;flex-shrink:0}',
    '.ea-rep-thumb.active{border-color:#18181b}',
    '.ea-rep-thumb img{width:100%;height:100%;object-fit:cover;display:block}',
    '.ea-rep-thumb-add{width:58px;height:74px;border-radius:8px;border:1.5px dashed #d4d4d8;background:#fafafa;color:#71717a;font-size:11px;display:inline-flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;cursor:pointer;flex-shrink:0}',
    '.ea-rep-thumb-add:hover{border-color:#18181b;color:#18181b}',
    '.ea-rep-strip{display:flex;gap:8px;overflow-x:auto;padding-bottom:2px;align-items:center}',
    '.ea-rep-grid{display:grid;grid-template-columns:300px minmax(0,1fr);gap:18px;align-items:start}',
    '@media(max-width:720px){.ea-rep-grid{grid-template-columns:1fr}}',
    '.ea-rep-stage{position:relative;width:100%;aspect-ratio:3/4;border-radius:12px;overflow:hidden;background:#18181b;border:1px solid #e4e4e7}',
    '.ea-rep-stage>img,.ea-rep-stage>video{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;display:block}',
    '.ea-rep-stage-ops{position:absolute;top:10px;right:10px;z-index:5;display:flex;gap:6px}',
    '.ea-rep-stage-ops .ea-btn{background:rgba(24,24,27,.68);color:#fff;border-color:rgba(255,255,255,.22);backdrop-filter:blur(6px)}',
    '.ea-rep-stage-ops .ea-btn:hover{background:rgba(24,24,27,.88)}',
    '.ea-rep-ref-tile{position:relative;width:54px;height:54px;border-radius:8px;overflow:hidden;border:2px solid #e4e4e7;background:#f4f4f5;cursor:pointer;flex-shrink:0;padding:0}',
    '.ea-rep-ref-tile.active{border-color:#ff2442;box-shadow:0 0 0 1px #ff2442}',
    '.ea-rep-ref-tile img{width:100%;height:100%;object-fit:cover;display:block}',
    '.ea-rep-prod-idx{position:absolute;top:2px;left:2px;min-width:16px;height:16px;padding:0 4px;border-radius:999px;background:#16a34a;color:#fff;font-size:10px;font-weight:700;display:inline-flex;align-items:center;justify-content:center;line-height:1;box-shadow:0 1px 3px rgba(0,0,0,.3);pointer-events:none}',
    '.ea-wysiwyg{display:grid;grid-template-columns:256px 1fr;gap:16px;align-items:start}',
    '.ea-pv-stage{position:relative;width:100%;border-radius:12px;overflow:hidden;background:#18181b;border:1px solid #e4e4e7;box-shadow:0 4px 16px rgba(0,0,0,.06)}',
    '.ea-pv-stage img{width:100%;height:100%;object-fit:cover;display:block}',
    '.ea-pv-stage-ops{position:absolute;top:10px;right:10px;display:flex;align-items:center;gap:6px;z-index:4}',
    '.ea-pv-glass-btn{display:inline-flex;align-items:center;gap:4px;height:28px;padding:0 10px;border-radius:8px;border:1px solid rgba(255,255,255,.16);background:rgba(24,24,27,.72);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);color:#fff;font-size:11.5px;font-weight:500;cursor:pointer;font-family:inherit;transition:background .12s,color .12s,border-color .12s}',
    '.ea-pv-glass-btn:hover{background:rgba(24,24,27,.88)}',
    '.ea-pv-glass-btn.active{background:#fff;color:#18181b;border-color:#fff;box-shadow:0 2px 8px rgba(0,0,0,.18)}',
    '.ea-pv-nav{position:absolute;top:50%;transform:translateY(-50%);width:28px;height:28px;border-radius:999px;border:none;background:rgba(24,24,27,.52);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);color:#fff;font-size:15px;line-height:1;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;z-index:4;transition:background .12s}',
    '.ea-pv-nav:hover{background:rgba(24,24,27,.82)}',
    '.ea-pv-nav.prev{left:8px}',
    '.ea-pv-nav.next{right:8px}',
    '.ea-pv-counter{position:absolute;left:10px;bottom:10px;padding:2px 8px;border-radius:999px;background:rgba(24,24,27,.62);backdrop-filter:blur(6px);color:#fff;font-size:10.5px;font-weight:500;z-index:3}',
    '.ea-pv-overlay{position:absolute;left:12px;right:12px;top:46px;display:flex;flex-direction:column;gap:4px;pointer-events:none;z-index:2}',
    '.ea-pv-overlay.douyin_punch{top:46%;transform:translateY(-50%);align-items:center;text-align:center;gap:2px}',
    '.ea-pv-overlay.douyin_pill{top:18%;align-items:center;text-align:center}',
    '.ea-pv-overlay-main{font-size:17px;font-weight:800;line-height:1.25;color:#fff;text-shadow:0 1px 0 #18181b,0 -1px 0 #18181b,1px 0 0 #18181b,-1px 0 0 #18181b,0 2px 8px rgba(0,0,0,.55);transform:rotate(-1.5deg)}',
    '.ea-pv-overlay-punch{font-size:16px;font-weight:800;line-height:1.28;color:#fff;text-shadow:0 1.5px 0 #111,0 -1.5px 0 #111,1.5px 0 0 #111,-1.5px 0 0 #111,1px 1px 0 #111,-1px -1px 0 #111,0 2px 6px rgba(0,0,0,.55)}',
    '.ea-pv-overlay-pill{display:inline-block;padding:5px 12px;border-radius:7px;background:#f2223e;color:#fff;font-size:14px;font-weight:700;line-height:1.25;box-shadow:0 3px 10px rgba(0,0,0,.22)}',
    '.ea-pv-overlay.tier_list{inset:0;top:0;left:0;right:0;padding:12px 10px;background:rgba(17,17,21,.92);justify-content:center;gap:5px}',
    '.ea-pv-tier-hd{font-size:13px;font-weight:800;color:#fff;text-align:center;line-height:1.2;margin-bottom:2px}',
    '.ea-pv-tier-row{display:flex;align-items:center;gap:6px;padding:4px 6px;border-radius:6px;background:#1e1e24;border:1px solid #2e2e36}',
    '.ea-pv-tier-row.hero{background:#24191d;border-color:#e82e38}',
    '.ea-pv-tier-rk{width:38px;text-align:center;padding:3px 0;border-radius:4px;font-size:10px;font-weight:800;flex-shrink:0}',
    '.ea-pv-tier-tx{min-width:0;flex:1;font-size:10.5px;color:#fff;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.ea-pv-overlay.scrapbook{inset:0;top:0;left:0;right:0;padding:12px;justify-content:flex-start}',
    '.ea-pv-sb-hl{align-self:center;font-size:18px;font-weight:900;line-height:1.2;color:#fffdf8;text-shadow:0 1.5px 0 #352319,0 -1.5px 0 #352319,1.5px 0 0 #352319,-1.5px 0 0 #352319,0 3px 8px rgba(53,35,25,.45);transform:rotate(-2.5deg);margin-top:4px}',
    '.ea-pv-sb-banner{align-self:center;padding:3px 10px;border-radius:999px;background:#fbe68b;color:#352319;font-size:10.5px;font-weight:700;box-shadow:0 2px 6px rgba(53,35,25,.2);transform:rotate(-1.5deg)}',
    '.ea-pv-sb-cloud{align-self:flex-end;max-width:74%;padding:6px 10px;border-radius:16px;background:rgba(255,253,246,.95);color:#352319;font-size:10.5px;font-weight:600;line-height:1.35;box-shadow:0 3px 10px rgba(40,28,18,.18);margin-top:16px}',
    '.ea-pv-sb-tag{align-self:flex-start;max-width:76%;margin-top:auto;margin-bottom:18px;padding:5px 9px;border-radius:10px;background:rgba(255,253,248,.94);color:#352319;font-size:10.5px;font-weight:600;line-height:1.35;box-shadow:0 3px 8px rgba(40,28,18,.16)}',
    '.ea-pv-sb-sticky{align-self:flex-end;position:relative;padding:9px 10px 7px;border-radius:4px;background:#fcf2c0;color:#352319;font-size:10px;font-weight:700;line-height:1.55;box-shadow:0 4px 10px rgba(40,28,18,.24);transform:rotate(-3deg);margin-top:6px}',
    '.ea-pv-sb-sticky::before{content:"";position:absolute;top:-5px;left:50%;transform:translateX(-50%);width:22px;height:10px;border-radius:2px;background:rgba(239,224,168,.85)}',
    '.ea-pv-overlay-sub{align-self:flex-start;padding:2px 8px;border-radius:6px;background:rgba(255,255,255,.92);color:#18181b;font-size:11px;font-weight:600;box-shadow:0 2px 6px rgba(0,0,0,.12)}',
    '.ea-pv-scene-pill{position:absolute;right:10px;bottom:10px;max-width:66%;display:inline-flex;align-items:center;gap:5px;padding:3px 8px 3px 4px;border-radius:999px;border:none;background:rgba(24,24,27,.72);color:#fff;font-size:10.5px;backdrop-filter:blur(6px);z-index:3;cursor:pointer;font-family:inherit}',
    '.ea-pv-scene-pill img{width:16px;height:16px;border-radius:999px;object-fit:cover;flex-shrink:0}',
    '.ea-pv-scene-pill span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.ea-pv-post{display:flex;flex-direction:column;gap:7px;padding:12px 14px;border-radius:12px;border:1px solid #e4e4e7;background:#fff;min-height:280px}',
    '.ea-pv-edit-title{width:100%;border:1px solid transparent;border-radius:6px;background:transparent;padding:3px 6px;margin:0 -6px;font-size:14.5px;font-weight:700;color:#18181b;line-height:1.35;outline:none;font-family:inherit;transition:border-color .12s,background .12s}',
    '.ea-pv-edit-title:hover{border-color:#e4e4e7;background:#fafafa}',
    '.ea-pv-edit-title:focus{border-color:#18181b;background:#fff}',
    '.ea-pv-edit-cover{width:100%;border:1px solid transparent;border-radius:6px;background:#fafafa;padding:4px 7px;font-size:11.5px;font-weight:600;color:#52525b;line-height:1.4;outline:none;font-family:inherit;resize:none;transition:border-color .12s,background .12s}',
    '.ea-pv-edit-cover:hover{border-color:#e4e4e7}',
    '.ea-pv-edit-cover:focus{border-color:#18181b;background:#fff;color:#18181b}',
    '.ea-pv-edit-body{width:100%;border:1px solid transparent;border-radius:6px;background:transparent;padding:4px 6px;margin:0 -6px;font-size:12.5px;color:#3f3f46;line-height:1.6;outline:none;font-family:inherit;resize:vertical;min-height:84px;transition:border-color .12s,background .12s}',
    '.ea-pv-edit-body:hover{border-color:#e4e4e7;background:#fafafa}',
    '.ea-pv-edit-body:focus{border-color:#18181b;background:#fff}',
    '.ea-pv-edit-tags{width:100%;border:1px solid transparent;border-radius:6px;background:transparent;padding:2px 6px;margin:0 -6px;font-size:11.5px;color:#2563eb;outline:none;font-family:inherit}',
    '.ea-pv-edit-tags:hover{border-color:#e4e4e7;background:#fafafa}',
    '.ea-pv-edit-tags:focus{border-color:#2563eb;background:#fff}',
    '.ea-pv-edit-meta{width:100%;border:1px solid transparent;border-radius:6px;background:transparent;padding:2px 6px;font-size:11px;color:#71717a;outline:none;font-family:inherit}',
    '.ea-pv-edit-meta:hover{border-color:#e4e4e7;background:#fafafa}',
    '.ea-pv-edit-meta:focus{border-color:#18181b;background:#fff;color:#18181b}',
    '.ea-pv-prod{margin-top:auto;display:flex;align-items:center;gap:8px;padding:7px 9px;border-radius:8px;background:#fafafa;border:1px solid #f4f4f5;font-size:11.5px}',
    '.ea-pv-prod img{width:28px;height:28px;border-radius:6px;object-fit:cover;flex-shrink:0}',
    '.ea-pv-prod-sel{width:100%;border:1px solid transparent;border-radius:5px;background:transparent;padding:1px 2px;margin-left:-2px;font-size:12px;font-weight:600;color:#18181b;outline:none;font-family:inherit;cursor:pointer}',
    '.ea-pv-prod-sel:hover{border-color:#e4e4e7;background:#fff}',
    '.ea-pv-prod-sel:focus{border-color:#18181b;background:#fff}',
    '.ea-pv-drawer{padding:10px 12px;border-radius:10px;border:1px solid #e4e4e7;background:#fafafa;display:flex;flex-direction:column;gap:8px}',
    '@media(max-width:680px){.ea-wysiwyg{grid-template-columns:1fr}}',
    '.ea-gen-adv{border-top:1px solid #f4f4f5;padding-top:12px;display:flex;flex-direction:column;gap:10px}',
    '.ea-wiz-bar{display:flex;align-items:center;gap:6px;padding-bottom:10px;border-bottom:1px solid #f4f4f5;flex-wrap:wrap}',
    '.ea-wiz-step{display:inline-flex;align-items:center;gap:5px;border:none;background:transparent;padding:4px 8px;border-radius:6px;font-size:12px;font-weight:500;color:#a1a1aa;cursor:pointer;font-family:inherit}',
    '.ea-wiz-step:hover:not(:disabled){background:#f4f4f5;color:#18181b}',
    '.ea-wiz-step:disabled{cursor:default}',
    '.ea-wiz-step.done{color:#059669}',
    '.ea-wiz-step.active{background:#18181b;color:#fff;font-weight:600}',
    '.ea-wiz-num{width:16px;height:16px;border-radius:999px;background:#e4e4e7;color:#52525b;font-size:10px;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0}',
    '.ea-wiz-step.active .ea-wiz-num{background:rgba(255,255,255,.22);color:#fff}',
    '.ea-wiz-step.done .ea-wiz-num{background:#10b981;color:#fff}',
    '.ea-wiz-sep{color:#d4d4d8;font-size:11px}',
    '.ea-wiz-topic-list{display:flex;flex-direction:column;gap:8px;max-height:250px;overflow-y:auto;padding-right:2px}',
    '.ea-wiz-topic-item{width:100%;text-align:left;border:1.5px solid #e4e4e7;border-radius:10px;background:#fff;padding:10px 12px;cursor:pointer;font-family:inherit;display:flex;flex-direction:column;gap:5px;transition:border-color .12s,background .12s}',
    '.ea-wiz-topic-item:hover{border-color:#a1a1aa;background:#fafafa}',
    '.ea-wiz-topic-item.active{border-color:#18181b;background:#fafafa;box-shadow:0 0 0 2px rgba(24,24,27,.08)}',
    '.ea-wiz-base-strip{display:flex;gap:8px;overflow-x:auto;padding:2px 2px 6px}',
    '.ea-base-tile{position:relative;width:72px;height:72px;border-radius:8px;border:1.5px solid #e4e4e7;background:#fafafa;overflow:hidden;flex-shrink:0;cursor:pointer;padding:0;transition:border-color .12s,box-shadow .12s}',
    '.ea-base-tile:hover{border-color:#a1a1aa}',
    '.ea-base-tile.active{border-color:#18181b;box-shadow:0 0 0 2px rgba(24,24,27,.14)}',
    '.ea-base-tile img{width:100%;height:100%;object-fit:cover;display:block}',
    '.ea-base-idx{position:absolute;right:4px;top:4px;padding:1px 5px;border-radius:4px;background:#18181b;color:#fff;font-size:9px;font-weight:600}',
    '.ea-base-lbl{position:absolute;left:0;right:0;bottom:0;padding:8px 4px 2px;background:linear-gradient(transparent,rgba(0,0,0,.72));color:#fff;font-size:9px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-align:left}',
    '.ea-wiz-fallback{border:1px solid #fde68a;background:#fffbeb;border-radius:8px;padding:10px 12px;display:flex;align-items:center;justify-content:space-between;gap:10px;font-size:12px;color:#92400e}',
    '.ea-box.err{border-color:#fecdd3;background:#fff1f2;color:#be123c}',
    '.ea-rule-box{padding:10px;border-radius:6px;background:#fafafa;border:1px solid #e4e4e7;font-size:11px;color:#52525b;line-height:1.6}',
    '.ea-log-box{max-height:170px;overflow-y:auto;padding:10px 12px;border-radius:6px;background:#18181b;color:#e4e4e7;font-size:11px;line-height:1.6;display:flex;flex-direction:column;gap:4px}',
    '.ea-log-line{display:flex;gap:8px;align-items:flex-start}',
    '.ea-log-ts{color:#71717a;flex-shrink:0}',
    '.ea-auth-card{border:1px solid #fde68a;background:#fffbeb;border-radius:8px;padding:14px;display:flex;flex-direction:column;gap:12px;color:#78350f}',
    '.ea-auth-grid{display:flex;flex-wrap:wrap;gap:14px;align-items:flex-start}',
    '.ea-auth-qr{display:block;max-width:260px;max-height:240px;width:auto;height:auto;border-radius:8px;border:1px solid #e4e4e7;background:#fff;object-fit:contain;cursor:zoom-in}',
    '.ea-auth-link{display:inline-flex;align-items:center;gap:4px;color:#1d4ed8;text-decoration:underline;word-break:break-all;font-size:11px}',
    '.ea-proof-wrap{margin-top:6px;padding:8px;border-radius:6px;border:1px solid #e4e4e7;background:#fafafa;display:flex;flex-direction:column;gap:6px}',
    '.ea-proof-img{display:block;max-width:100%;max-height:200px;width:auto;height:auto;border-radius:5px;border:1px solid #e4e4e7;background:#fff;object-fit:contain;cursor:zoom-in}',
    '.ea-set-bar{display:flex;flex-wrap:wrap;align-items:center;gap:6px}',
    '.ea-set-pill{display:inline-flex;align-items:center;gap:5px;padding:4px 9px;border-radius:6px;border:1px solid #e4e4e7;background:#fff;color:#52525b;font-size:11px;font-weight:500;cursor:pointer;font-family:inherit;transition:border-color .12s,background .12s,color .12s}',
    '.ea-set-pill:hover{border-color:#a1a1aa;color:#18181b}',
    '.ea-set-pill.active{border-color:#2563eb;background:#eff6ff;color:#1d4ed8;font-weight:600}',
    '.ea-set-pill-act{border:none;background:transparent;padding:1px;color:inherit;opacity:.75;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;border-radius:3px}',
    '.ea-set-pill-act:hover{opacity:1;background:rgba(37,99,235,.12)}',
    '.ea-set-pill-act.del:hover{color:#e11d48;background:rgba(225,29,72,.1)}',
    '.ea-set-rename-input{width:84px;border:1px solid #2563eb;border-radius:4px;background:#fff;color:#18181b;font-size:11px;font-weight:500;padding:1px 5px;outline:none;font-family:inherit}',
    '.ea-set-add{display:inline-flex;align-items:center;gap:4px;padding:4px 9px;border-radius:6px;border:1px dashed #d4d4d8;background:#fff;color:#52525b;font-size:11px;font-weight:500;cursor:pointer;font-family:inherit}',
    '.ea-set-add:hover{border-color:#71717a;color:#18181b;background:#fafafa}',
    '.ea-set-meta{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin:6px 0 10px;font-size:11px;color:#71717a}',
    '.ea-set-panel{background:#fff;border:1px solid #e4e4e7;border-radius:12px;padding:18px 20px;display:flex;flex-direction:column;gap:16px}',
    '.ea-set-panel-hd{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding-bottom:12px;border-bottom:1px solid #f4f4f5}',
    '.ea-set-sec{display:flex;flex-direction:column;gap:8px}',
    '.ea-set-sec-hd{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;font-weight:600;color:#27272a}',
    '.ea-set-grid{display:flex;flex-wrap:wrap;gap:10px;align-items:flex-start}',
    '.ea-set-tile{position:relative;width:68px;height:68px;border-radius:8px;border:1px solid #e4e4e7;overflow:hidden;background:#fafafa;flex-shrink:0}',
    '.ea-set-tile img{width:100%;height:100%;object-fit:cover;display:block}',
    '.ea-set-tile:hover .ea-mini-del{display:flex}',
    '.ea-set-slot{width:68px;height:68px;border-radius:8px;border:1px dashed #d4d4d8;background:#fafafa;color:#a1a1aa;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:3px;cursor:pointer;font-size:10px;font-family:inherit;flex-shrink:0}',
    '.ea-set-slot:hover{border-color:#71717a;color:#3f3f46;background:#fff}',
    '.ea-set-spec-card{width:76px;display:flex;flex-direction:column;align-items:center;gap:5px;flex-shrink:0}',
    '.ea-set-spec-box{position:relative;width:68px;height:68px;border-radius:8px;border:1px solid #e4e4e7;overflow:hidden;background:#fafafa;cursor:pointer;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;color:#a1a1aa;font-size:10px;padding:0;font-family:inherit}',
    '.ea-set-spec-box:hover{border-color:#71717a;color:#3f3f46}',
    '.ea-set-spec-box img{width:100%;height:100%;object-fit:cover;display:block}',
    '.ea-set-spec-box:hover .ea-mini-del{display:flex}',
    '.ea-set-spec-name{width:100%;font-size:11px;color:#52525b;text-align:center;line-height:1.3;word-break:break-all;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}',
    '.ea-inh-img{opacity:.72}',
    '.ea-inh-badge{position:absolute;left:3px;top:3px;padding:0 4px;border-radius:3px;background:rgba(24,24,27,.65);color:#fff;font-size:9px;line-height:14px;pointer-events:none}',
    '.ea-rep-bar{position:absolute;left:0;right:0;bottom:0;padding:2px 0;background:rgba(24,24,27,.72);color:#fff;font-size:10px;text-align:center;opacity:0;transition:opacity .12s;pointer-events:auto;cursor:pointer;z-index:2}',
    '.ea-rep-bar:hover{background:rgba(24,24,27,.94)}',
    '.ea-set-tile:hover .ea-rep-bar,.ea-det-img:hover .ea-rep-bar,.ea-set-spec-box:hover .ea-rep-bar,.ea-scene-thumb:hover .ea-rep-bar,.ea-spec-thumb:hover .ea-rep-bar{opacity:1}',
    '.ea-dragging{opacity:.4 !important}',
    '.ea-drag-over{border-color:#2563eb !important;box-shadow:0 0 0 2px rgba(37,99,235,.45) !important}',
    '.ea-cov-picker{margin-top:8px;padding:10px;border-radius:10px;border:1px solid #e4e4e7;background:#fafafa;display:flex;flex-direction:column;gap:8px}',
    '.ea-cov-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px}',
    '.ea-cov-card{position:relative;aspect-ratio:3/4;border-radius:6px;overflow:hidden;border:1.5px solid #e4e4e7;background:#18181b;padding:0;cursor:pointer;transition:border-color .12s,transform .12s}',
    '.ea-cov-card:hover{border-color:#18181b;transform:translateY(-1px)}',
    '.ea-cov-card.best{border-color:#2563eb}',
    '.ea-cov-card img{width:100%;height:100%;object-fit:cover;display:block}',
    '.ea-cov-ts{position:absolute;left:4px;bottom:4px;padding:1px 5px;border-radius:4px;background:rgba(24,24,27,.72);color:#fff;font-size:9.5px;font-weight:500;line-height:1.3}',
    '.ea-cov-best{position:absolute;right:4px;top:4px;padding:1px 5px;border-radius:4px;background:#2563eb;color:#fff;font-size:9px;font-weight:600;line-height:1.3}',
    '.ea-hero-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:24px;text-align:center;color:#71717a}',
    '.ea-lightbox{position:fixed;inset:0;z-index:9999;background:rgba(9,9,11,.88);backdrop-filter:blur(4px);display:flex;flex-direction:column;align-items:center;justify-content:center;padding:24px}',
    '.ea-lightbox-img{max-width:92vw;max-height:82vh;object-fit:contain;border-radius:8px;box-shadow:0 20px 50px rgba(0,0,0,.55);background:#18181b}',
    '.ea-lightbox-bar{margin-top:12px;display:flex;align-items:center;gap:12px;color:#e4e4e7;font-size:12px;max-width:90vw;flex-wrap:wrap;justify-content:center}',
    '.ea-lightbox-link{color:#a5b4fc;text-decoration:none;border:1px solid rgba(165,180,252,.35);border-radius:999px;padding:2px 10px;font-size:11px}',
    '.ea-lightbox-link:hover{background:rgba(165,180,252,.15)}',
    '.ea-lightbox-close{position:fixed;top:18px;right:22px;width:36px;height:36px;border-radius:999px;border:1px solid rgba(255,255,255,.22);background:rgba(24,24,27,.75);color:#fff;font-size:20px;line-height:1;cursor:pointer;display:flex;align-items:center;justify-content:center}',
    '.ea-lightbox-close:hover{background:rgba(39,39,42,.95)}',
    '.ea-lightbox-nav{position:fixed;top:50%;transform:translateY(-50%);width:40px;height:40px;border-radius:999px;border:1px solid rgba(255,255,255,.2);background:rgba(24,24,27,.75);color:#fff;cursor:pointer;display:flex;align-items:center;justify-content:center}',
    '.ea-lightbox-nav:hover{background:rgba(39,39,42,.95)}',
    '.ea-lightbox-nav.prev{left:20px}.ea-lightbox-nav.next{right:20px}',
  ].join('\n');

  function esc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function injectStyle() {
    if (document.getElementById('ea-oil-style')) return;
    var style = document.createElement('style');
    style.id = 'ea-oil-style';
    style.textContent = STYLES;
    (document.head || document.documentElement).appendChild(style);
  }

  function buildAgentPrompt(task, command, userPrompt, chips) {
    var meta = TASK_META[command] || TASK_META.generate_image;
    var needsEgo = command === 'publish_product' || command === 'fetch_metrics' || command === 'delist_product' || command === 'generate_image';
    var chipLines = (chips || []).map(function (c) { return '- ' + c.label; }).join('\n');
    var fb = task.fallbackContext || null;
    var httpOrigin = (typeof window !== 'undefined' && window.location && /^https?:\/\//i.test(window.location.origin || ''))
      ? window.location.origin
      : '';

    if (fb) {
      var targetSkill = fb.skillName || meta.skillName;
      var site = fb.site || 'unknown';
      var carrierRule = '';
      if (command === 'publish_product' && site === 'douyin') {
        carrierRule = '   【商品卡防误发渠道品红线】点击「发布相似品」后若出现选项弹窗，严禁勾选「设置渠道品」或进入 channel-goods-create 发布为渠道品！';
      } else if (command === 'publish_product' && site === 'douyinNote') {
        carrierRule = '   【带货图文发布红线】点「发布图文」打开弹窗 → 切「挂车图文」→ 上传 imagePaths 全部图片 → 先「选择商品」挂车（' + (fb.mountProductId || '') + '）→ 再「添加音乐」（推荐空则切「更多」）→ 最后填写/复核标题、正文与话题 → 滚动至「发布」提交，并回写 douyinNoteId 与纯文件名 proofImage。';
      } else if (command === 'publish_product' && site === 'xhsArkNote') {
        carrierRule = '   【小红书千帆图文发布红线】打开 https://ark.xiaohongshu.com/app-note/publisher?source=noteCreation-CreateCard → 精准定位「上传图片」对应的 file input（切勿误选「上传视频」）上传 imagePaths → 填标题（≤20字）与正文/话题 → 若需挂车则点「添加商品」搜索挂车，若小红书店铺无对应商品链接则关闭弹窗直接转为非挂车图文发布！完成后回写 xhsNoteId 与 proofImage。';
      } else if (command === 'publish_product' && site === 'xhsArk') {
        var specLines = Array.isArray(fb.specItems) && fb.specItems.length > 0
          ? fb.specItems.filter(function (s) { return s && s.imagePath; }).map(function (s) { return s.color + ':' + s.imagePath; }).join('；')
          : '无';
        carrierRule = '   【小红书千帆商品上架红线】打开 https://ark.xiaohongshu.com/app-item/good/create → 第一步点「上传图片」打开「选择图片」弹窗 → 点「上传本地图片」打开「本地上传」弹窗并上传商品主图 → 先点「本地上传」的「确认」再选中刚上传的图片点「选择图片」的「确认」→ 点「信息已确认，下一步」进入完整商品表单 → 若存在 mainVideoPath（' + (fb.mainVideoPath || '无') + '）必须同步上传到「主图视频」槽位 → 若存在规格图（' + specLines + '）必须勾选「添加规格图」并逐一上传到对应 SKU「规格图」槽位 → 填写标题、并核对**每一个 SKU 行（包含最后一个 SKU）**的售价（严禁低于底价）与库存均已成功填入（不能漏填最后一行）→ 提交上架并回写 xhsProductId 与 proofImage。';
      } else if (command === 'publish_product' && site === 'douyinVideo') {
        carrierRule = '   【带货视频发布红线】打开 https://fxg.jinritemai.com/ffa/content-tool/short-video → 点「单独发布」打开抽屉 → 确认「挂车短视频」→ 上传 videoPath 本地视频 → 先「选择商品」挂车（' + (fb.mountProductId || '') + '）再填标题、正文与话题（勿按 Escape）→ 滚动至「发布」提交，并回写 douyinVideoId 与纯文件名 proofImage。';
      } else if (task.contextRefs && task.contextRefs.mode === 'sync_products') {
        carrierRule = '   【增量同步红线】先调用 get_product_archive() 确认已有编码/商品ID，仅分页同步抖店「售卖中」（status=0&check_status=3）中产品库缺失的商品卡完整详情（主图/详情图/SKU矩阵/属性/卖点全部离线下载），本次最多导入 ' + Number(task.contextRefs.maxImportPerRun || 10) + ' 条，默认主卡，minPrice=最低SKU价，完成后调用 import_shop_products({ taskId: "' + task.taskId + '", products: [...], remainingNew, proofImage }) 回写！';
      }
      return [
        '【Script-First 自愈接管】固定脚本在执行电商任务时遇到页面改版或选择器失效，请你立即接管完成剩余步骤并沉淀新选择器（不要从头重复已完成步骤）：',
        '- taskId: ' + task.taskId,
        '- command: ' + command,
        '- 失败站点: ' + site,
        '- 失败阶段: ' + (fb.stage || 'unknown'),
        '- 失败原因: ' + (fb.reason || task.error || '选择器未匹配'),
        fb.url ? ('- 当前页面 URL: ' + fb.url) : '',
        fb.draft ? ('- 已生成好的文案与提示词（直接复用，无需重写）: ' + JSON.stringify(fb.draft)) : '',
        fb.title ? ('- 标题: ' + fb.title) : '',
        fb.body ? ('- 正文: ' + fb.body) : '',
        (Array.isArray(fb.hashtags) && fb.hashtags.length) ? ('- 话题: ' + fb.hashtags.map(function (h) { return '#' + String(h).replace(/^#+/, ''); }).join(' ')) : '',
        (Array.isArray(fb.imagePaths) && fb.imagePaths.length) ? ('- 待上传图片绝对路径: ' + JSON.stringify(fb.imagePaths)) : '',
        fb.videoPath ? ('- 待上传视频绝对路径: ' + fb.videoPath) : '',
        fb.coverPath ? ('- 视频封面绝对路径: ' + fb.coverPath) : '',
        fb.baseImagePath ? ('- 垫图绝对路径: ' + fb.baseImagePath) : '',
        fb.outputFilename ? ('- 目标保存文件名（存入 /Users/cz/.dsh/ecom-autopilot/plugin/data/uploads/' + fb.outputFilename + '）: ' + fb.outputFilename) : '',
        fb.queueId ? ('- 当前待发布 queueId: ' + fb.queueId + (fb.mainCardCode ? ('（主卡编码: ' + fb.mainCardCode + '）') : (fb.mountProductId ? ('（挂载商品 ID: ' + fb.mountProductId + '）') : ''))) : '',
        fb.douyinProductId ? ('- 目标抖店商品 ID: ' + fb.douyinProductId) : '',
        fb.douyinNoteId ? ('- 目标抖店图文作品 ID: ' + fb.douyinNoteId) : '',
        fb.douyinVideoId ? ('- 目标抖店视频作品 ID: ' + fb.douyinVideoId) : '',
        fb.snapshot ? ('\n页面精简元素快照（供直接定位，避免多余 snapshot）：\n```\n' + fb.snapshot + '\n```') : '',
        '',
        '自愈要求：',
        '1. 复用 Ego (Lite) 已有 TaskSpace（ecom-autopilot：先 listTaskSpaces()，按 ownership 选 claimTaskSpace/takeOverTaskSpace/taskSpace，再从 tabs() adopt 已有标签页），加载 `' + targetSkill + '` 与 `ego-browser` 完成该任务。',
        carrierRule,
        '2. 完成后直接调用原生插件工具回写结果（务必传入 taskId="' + task.taskId + '"' + (httpOrigin ? ('；如原生工具不可见，可 POST ' + httpOrigin + DEFAULT_API_BASE + '/mcp/<toolName>') : '') + '）。',
        '3. 关键沉淀：定位到新选择器后，务必调用 `update_site_selectors({ site: "' + (fb.site || 'jimeng') + '", patch: { ... } })` 将有效选择器写回 selectors.json，让下次执行恢复 0-Token 极速脚本。',
      ].filter(Boolean).join('\n');
    }

    return [
      '请立即执行电商自运营原子任务（严禁停留在计划阶段，直接开始执行）：',
      '- taskId: ' + task.taskId,
      '- command: ' + command,
      '- 必读技能: `' + meta.skillName + '`' + (needsEgo ? ' 与 `ego-browser`' : ''),
      '- 用户指令: ' + (userPrompt || task.prompt),
      chipLines ? ('- 注入记忆:\n' + chipLines) : '',
      '- contextRefs: ' + JSON.stringify(task.contextRefs || {}),
      '',
      '执行步骤要求：',
      '1. 先加载 `' + meta.skillName + '` 技能' + (needsEgo ? '，复用 Ego (Lite) TaskSpace（ecom-autopilot）执行浏览器动作' : '') + '。',
      '2. 调用插件工具读取最小上下文切片，完成后及时调用对应插件工具回写（传入 taskId="' + task.taskId + '"）。',
    ].filter(Boolean).join('\n');
  }

  function mountWorkbench(container, options) {
    injectStyle();
    var apiBase = (options && options.apiBase) || DEFAULT_API_BASE;
    var dshBridge = (options && options.dshBridge) || null;

    var ui = {
      data: null,
      loading: true,
      tab: 'overview',         // overview (总览大屏+待办) | launch (图文：待发布+已发布) | assets (资产：素材|案例|产品)
      launchSub: 'pending',    // pending (待发布) | published (已发布/赛马)
      launchType: 'all',       // all | live | note
      page: 'tabs',            // tabs | product_detail | note_detail | video_detail | viral_detail | copy_detail
      returnTab: 'assets',
      raceSub: 'table',        // table | copy | viral
      raceView: 'all',         // all | winners | redlines
      raceType: 'all',         // all | card | note | video
      raceFilter: 'all',       // all | win | observing | lose | zero
      raceSearch: '',
      copyProfileId: '',
      copyProductInput: '',
      copyPointsInput: '',
      copyGenerating: false,
      activeCopyId: null,
      copyDetailType: 'all',
      prodSub: 'all',          // all | main | sub
      prodSearch: '',
      activeProfileId: null,
      peDraft: null,
      peHeroIdx: 0,
      imgPreview: null,          // { items: [{ src, label }], index: 0 }
      promptPreviewSeq: 0,
      peSkuIdx: 0,
      peSpecsExpanded: false,
      pePreviewSource: 'main', // main | sku | video
      peSubTab: 'detail',     // detail | selling | scenes
      peScenePlanning: false,
      peAddingVariantSceneId: '',
      peSceneCarrierMap: {},   // sceneId -> 'card' | 'note' | 'video'
      peSetPanelOpen: false,
      peRenamingSetId: null,
      peAutoFilling: false,
      peHighlightAttrs: false,
      activeNoteId: null,
      neDraft: null,
      neHeroIdx: 0,
      activeVideoId: null,
      veDraft: null,
      vePreviewSource: 'video', // video | cover
      activeViralId: null,
      viralDeconstructing: false,
      viralHighlightPrompt: false,
      viralCleared: false,
      quotaOpen: false,
      apConfirmModal: null,    // { mode: 'enable'|'tick', loading, submitting, actions, rules, error }
      taskModal: null,         // pre-flight & standalone execution modal
      taskPollTimer: null,
      queueModalOpen: false,
      botQuery: '',
      botChips: [],
      botDismissed: {},
      toast: null,
      toastTimer: null,
      assetsSubTab: 'media',    // media (Live资产池) | cases | products
      wallPages: { launch: 1, media: 1, products: 1, cases: 1 },
      wallPageSize: 8,          // 8 | 16 | 32 | 128
      mediaTypeFilter: 'all',   // all | live | video | image
      mediaRsiFilter: 'all',    // all | winner | new | eliminated
      mediaSearch: '',
      mediaSelectedIds: {},
      mediaAssembling: false,
      mediaAssembleProfileId: '',
      mediaDockMoreOpen: false,
      mediaSearchOpen: false,
      mediaImporting: false,
      mediaExporting: false,
      mediaPhotosImporting: false,
      nePhotosImporting: false,
      neReassembling: false,
      noteQrModal: null,
      mediaImportModal: null,
      dailyPackQrModal: null,
      apCommandText: '',
      apCommandSending: false,
      dashComp: {
        mode: 'auto', // auto | product_only | bg_only | hand_only
        plusOpen: false,
        swapSlot: '', // '' | 'live' | 'product' | 'bg' | 'hand'
        uploadTarget: '', // 'live' | 'product' | 'bg' | 'hand'
        modeMenuOpen: false,
        modelMenuOpen: false,
        refLives: [],
        refProfileId: '',
        refProductImages: [],
        refSceneId: '',
        refHandId: '',
        videoModel: '',
        videoResolution: '',
        llmModelKey: '',
        uploading: false,
      },
      dashBatchPhotosImporting: false,
      dashFeedExpanded: false,
      rulesAdvOpen: false,
      llmMeta: null,
      llmMetaLoading: false,
      aiPolishLoading: '',
      aiPolishFlash: '',
      mediaAiTaggingId: '',
      cfgDraft: null,
      mediaDetailModal: null,   // { id: string, mediaMode: 'live'|'image', tagInput: '' }
      caseMediaFilter: 'all', // all | image | live
      casePlatformFilter: 'all', // all | douyin | xiaohongshu
      caseImportInput: '',
      caseImporting: false,
      casePatrolling: false,
      rsiEvolving: false,
      caseAuthAlert: null,
      caseDetailModal: null, // { id: string, slideIdx: number, showRepInfo: boolean }
      neLiveMode: 'live',    // live | image in note detail
      neLiveConverting: false,
      neCoverPicker: null,   // { noteId, slotIndex, loading, applying, frames, bestIndex, durationSec }
      sceneLibSearch: '',
      sceneLibKindFilter: 'all',
      sceneLibUploading: false,
      sceneLibTaggingId: '',
      sceneLibEditingId: '',
      topicSearch: '',
      topicProfileFilter: '',
      topicPlanning: false,
      teDraft: null,
      teProfileId: '',
      teCarrier: 'card',       // card | note | video
      teAddingVar: false,
      modalSceneUploading: false,
      uploadingSkuIdx: 0,
      uploadingSpecColor: '',
      replacingMedia: null,    // { kind: 'main' | 'detail', idx: number }
      dragMedia: null,         // { kind: 'main' | 'detail', fromIdx: number }
      jimengMeta: { loading: false, loaded: false, signedIn: false, credits: null, models: [], defaultModel: '', videoModels: [], defaultVideoModel: '', defaultResolution: '1.5k', minCreditsToKeep: 0 },
    };

    function loadJimengMeta(force) {
      if (ui.jimengMeta.loading) return;
      if (ui.jimengMeta.loaded && !force) return;
      ui.jimengMeta.loading = true;
      api('/jimeng/meta' + (force ? '?refresh=1' : '')).then(function (data) {
        ui.jimengMeta = Object.assign({ loading: false, loaded: true }, data || {});
        if (ui.taskModal && ui.taskModal.command === 'generate_image' && !ui.taskModal.task) {
          var refs = ui.taskModal.contextRefs || {};
          if (!refs.jimengResolutionUserPicked && ui.jimengMeta.defaultResolution) {
            refs.jimengResolution = ui.jimengMeta.defaultResolution;
          } else if (!refs.jimengResolution) {
            refs.jimengResolution = ui.jimengMeta.defaultResolution || '1.5k';
          }
          ui.taskModal.contextRefs = refs;
          render();
        } else if (ui.quotaOpen) {
          render();
        }
      }).catch(function () {
        ui.jimengMeta.loading = false;
        ui.jimengMeta.loaded = true;
        if ((ui.taskModal && ui.taskModal.command === 'generate_image') || ui.quotaOpen) render();
      });
    }

    function mediaUrl(name) {
      if (!name) return '';
      var str = String(name).trim();
      if (/^\/Users\/.+\/uploads\/([^/]+)$/i.test(str)) {
        str = str.replace(/^.+\/uploads\//i, '');
      }
      if (/^(https?:|data:|blob:|\/)/.test(str)) return str;
      return apiBase + '/media/' + encodeURIComponent(str);
    }

    function videoUrl(name) {
      if (!name) return '';
      if (/^(https?:|data:|blob:|\/)/.test(name)) return name;
      return apiBase + '/video/' + encodeURIComponent(name);
    }

    function api(route, opts) {
      var o = opts || {};
      var method = o.method || 'GET';
      var headers = {};
      var body;
      if (o.body !== undefined) {
        headers['content-type'] = 'application/json';
        body = JSON.stringify(o.body);
      }
      return fetch(apiBase + route, { method: method, headers: headers, body: body, cache: 'no-store' })
        .then(function (res) {
          return res.text().then(function (txt) {
            var json = {};
            try { json = txt ? JSON.parse(txt) : {}; } catch (_) { json = { ok: false, error: txt.slice(0, 160) }; }
            if (!res.ok || json.ok === false) {
              var err = new Error(json.error || ('HTTP ' + res.status));
              err.code = json.code || 'API_ERROR';
              throw err;
            }
            return json.data !== undefined ? json.data : json;
          });
        });
    }

    function fmtLocalTime(iso, withSec) {
      var s = String(iso || '').trim();
      if (!s) return withSec ? '--:--:--' : '--:--';
      var d = new Date(s);
      if (isNaN(d.getTime())) return s.slice(11, withSec ? 19 : 16) || '--:--';
      var pad = function (n) { return n < 10 ? ('0' + n) : String(n); };
      return pad(d.getHours()) + ':' + pad(d.getMinutes()) + (withSec ? (':' + pad(d.getSeconds())) : '');
    }

    function showToast(msg, onUndo) {
      if (ui.toastTimer) clearTimeout(ui.toastTimer);
      ui.toast = { msg: msg, onUndo: onUndo || null };
      render();
      ui.toastTimer = setTimeout(function () {
        ui.toast = null;
        render();
      }, onUndo ? 5000 : 2800);
    }

    var claimedAutoLaunchIds = {};
    function maybeAutoLaunchPhotosTask(data) {
      if (!data || !dshBridge || !dshBridge.canRunAgent()) return;
      var pw = data.photosSharedWatch || null;
      var pendingId = pw && pw.pendingAutoLaunchTaskId ? String(pw.pendingAutoLaunchTaskId).trim() : '';
      if (!pendingId || claimedAutoLaunchIds[pendingId]) return;
      var tk = (Array.isArray(data.tasks) ? data.tasks : []).find(function (t) { return t && t.taskId === pendingId; });
      if (!tk || !tk.autoLaunchPending || tk.sessionId || !tk.autoLaunchAgentPrompt) return;
      claimedAutoLaunchIds[pendingId] = true;
      api('/photos-watch/claim/' + encodeURIComponent(pendingId), { method: 'POST', body: {} }).then(function (res) {
        if (!res || !res.ok) return;
        showToast('检测到照片「' + (pw.albumName || '产品图') + '」新增实况图，已自动导入并启动剪辑组装…');
        dshBridge.launchTaskSession({
          task: tk,
          command: 'edit_product_video',
          cleanSession: true,
          heading: '共享相册「' + (pw.albumName || '产品图') + '」· 自动组装商品卡与图文',
          badge: String((tk.contextRefs && Array.isArray(tk.contextRefs.ids) ? tk.contextRefs.ids.length : 0)) + ' 组实况',
          agentPrompt: tk.autoLaunchAgentPrompt,
          onStateChange: loadState,
          onNavigateTab: function (targetTab) { ui.page = 'tabs'; ui.tab = targetTab; loadState(); },
          onOpenProfile: function (pid) { openProductDetail(pid, 'assets'); },
        }).catch(function (err) {
          showToast('自动拉起剪辑 Agent 失败：' + (err && err.message ? err.message : String(err)));
        });
      }).catch(function () {
        delete claimedAutoLaunchIds[pendingId];
      });
    }

    function loadState(opts) {
      var silent = Boolean(opts && opts.silent);
      var since = (silent && ui.data && ui.data.updatedAt) ? ('?since=' + encodeURIComponent(ui.data.updatedAt)) : '';
      return api('/state' + since).then(function (data) {
        if (data && data.unchanged) return ui.data;
        ui.data = data;
        ui.loading = false;
        render();
        maybeAutoLaunchPhotosTask(data);
        return data;
      }).catch(function (err) {
        if (silent) return ui.data;
        ui.loading = false;
        showToast('加载失败：' + err.message);
        render();
      });
    }

    function getProfile(id) {
      if (!ui.data || !id) return null;
      return ui.data.baseProfiles.find(function (p) { return p.id === id; }) || null;
    }

    // 平台读模型助手：/state.platforms 只含已启用平台；首屏未加载时按「已装」处理，避免文案闪变。
    function platformList() {
      return (ui.data && Array.isArray(ui.data.platforms)) ? ui.data.platforms : [];
    }
    function hasPlatform(pid) {
      if (!ui.data) return true;
      return platformList().some(function (p) { return p && p.id === pid; });
    }
    function platformLabel(pid) {
      var hit = platformList().filter(function (p) { return p && p.id === pid; })[0];
      if (hit && hit.label) return hit.label;
      return pid === 'xhs' ? '小红书' : (pid === 'douyin' ? '抖音' : String(pid || ''));
    }
    // 渠道并列表述只列已装平台：未安装平台的渠道名不得出现在文案里。
    function channelText(sep) {
      var labels = platformList().map(function (p) { return p && p.label; }).filter(Boolean);
      return labels.length ? labels.join(sep || ' / ') : '平台';
    }
    // 任务平台文案：优先显式平台；未指定时按当前启用平台推导（单平台显示该平台名，多平台显示「全渠道」），绝不硬编码回退抖店。
    function taskPlatformLabel(rawPlat, shopMode) {
      var p = String(rawPlat || '').trim().toLowerCase();
      if (p === 'xhs' || p === 'xiaohongshu') return shopMode ? '小红书店铺' : '小红书';
      if (p === 'douyin') return shopMode ? '抖店' : '抖音';
      var list = platformList();
      if (list.length === 1 && list[0]) {
        var onlyId = String(list[0].id || '').toLowerCase();
        if (onlyId === 'xhs') return shopMode ? '小红书店铺' : '小红书';
        if (onlyId === 'douyin') return shopMode ? '抖店' : '抖音';
        return String(list[0].label || '平台');
      }
      return shopMode ? (channelText(' / ') + '店铺') : '全渠道';
    }
    // 平台徽标：图标取自 /state.platforms[].icon（平台包清单声明），未装平台查不到即不渲染。
    function platformBadgeHtml(pid, kindLabel) {
      var key = String(pid || '').toLowerCase();
      if (!key) return '';
      var hit = platformList().filter(function (p) { return p && String(p.id).toLowerCase() === key; })[0];
      if (!hit || !hit.icon) return '';
      return '<span class="ea-plat-badge" title="' + esc((hit.label || '') + (kindLabel || '')) + '">' + hit.icon + '</span>';
    }
    // 首个声明某能力的已装平台（供快捷入口预填 publishPlatform / syncPlatform）。
    function firstCapPlatform(caps) {
      var ids = platformIdsForCaps(ui.data, caps);
      return ids.length > 0 ? ids[0] : '';
    }

    function findProfileForRecord(id, douyinProductId) {
      if (!ui.data) return null;
      if (id) {
        var exact = ui.data.baseProfiles.find(function (p) { return p.id === id; });
        if (exact) return exact;
      }
      var dyId = String(douyinProductId || '').trim();
      if (dyId) {
        var byDy = ui.data.baseProfiles.find(function (p) {
          return String(p.douyinProductId || '').trim() === dyId || String(p.code || '').trim() === dyId;
        });
        if (byDy) return byDy;
      }
      return null;
    }

    function getNote(id, douyinNoteId) {
      if (!ui.data || !Array.isArray(ui.data.graphicNotes)) return null;
      if (id) {
        var exact = ui.data.graphicNotes.find(function (n) { return n.id === id; });
        if (exact) return exact;
      }
      var extId = String(douyinNoteId || '').trim();
      if (extId) {
        return ui.data.graphicNotes.find(function (n) {
          return String(n.douyinNoteId || '').trim() === extId || String(n.xhsNoteId || '').trim() === extId;
        }) || null;
      }
      return null;
    }

    function getVideo(id, douyinVideoId) {
      if (!ui.data || !Array.isArray(ui.data.shortVideos)) return null;
      if (id) {
        var exact = ui.data.shortVideos.find(function (v) { return v.id === id; });
        if (exact) return exact;
      }
      var dyId = String(douyinVideoId || '').trim();
      if (dyId) {
        return ui.data.shortVideos.find(function (v) { return String(v.douyinVideoId || '').trim() === dyId; }) || null;
      }
      return null;
    }

    function getViral(id) {
      if (!ui.data) return null;
      return ui.data.viralRefs.find(function (v) { return v.id === id; }) || null;
    }

    function stopTaskPolling() {
      if (ui.taskPollTimer) {
        clearInterval(ui.taskPollTimer);
        ui.taskPollTimer = null;
      }
    }

    function escalateToAgentFallback(m, task) {
      if (!dshBridge || !dshBridge.canRunAgent()) return;
      var agentPrompt = buildAgentPrompt(task, m.command, m.prompt, m.chips);
      var modalSnapshot = {
        task: task,
        command: m.command,
        heading: m.heading + ' · Agent 自愈',
        badge: task.fallbackContext ? ('自愈: ' + (task.fallbackContext.stage || '')) : m.badge,
        agentPrompt: agentPrompt,
        onStateChange: loadState,
        onNavigateTab: function (targetTab) { ui.page = 'tabs'; ui.tab = targetTab; loadState(); },
        onOpenProfile: function (pid) { openProductDetail(pid, 'launch'); },
      };
      stopTaskPolling();
      ui.taskModal = null;
      render();
      dshBridge.launchTaskSession(modalSnapshot).catch(function (err) {
        showToast('自愈会话启动失败：' + (err && err.message ? err.message : String(err)));
      });
    }

    function pollActiveTask(taskId) {
      stopTaskPolling();
      ui.taskPollTimer = setInterval(function () {
        if (!ui.taskModal || !ui.taskModal.task || ui.taskModal.task.taskId !== taskId) {
          stopTaskPolling();
          return;
        }
        api('/tasks/' + encodeURIComponent(taskId)).then(function (fresh) {
          if (!ui.taskModal || !ui.taskModal.task || ui.taskModal.task.taskId !== taskId) return;
          var prevStatus = ui.taskModal.task.status;
          var prevUpdated = ui.taskModal.task.updatedAt;
          var prevLogLen = (ui.taskModal.task.logs || []).length;
          ui.taskModal.task = fresh;

          // Automatic LLM-Fallback escalation on selector/layout mismatch inside DSH Desktop!
          if (fresh.status === 'needs_fallback' && !ui.taskModal.fallbackTriggered && dshBridge && dshBridge.canRunAgent()) {
            ui.taskModal.fallbackTriggered = true;
            showToast('固定脚本检测到页面变化，自动切换内嵌 Agent 会话自愈…');
            escalateToAgentFallback(ui.taskModal, fresh);
            return;
          }

          if (fresh.status === 'done' || fresh.status === 'failed' || fresh.status === 'waiting_auth' || fresh.status === 'needs_fallback') {
            stopTaskPolling();
            loadState().then(function () {
              // Sync product detail draft immediately when single-slot regeneration completes
              if (fresh.status === 'done' && fresh.contextRefs && fresh.contextRefs.mode === 'generate_scenes' && ui.peDraft && ui.peDraft.id === fresh.contextRefs.profileId) {
                var latestSceneProf = getProfile(ui.peDraft.id);
                if (latestSceneProf) {
                  ui.peDraft.sceneImages = Array.isArray(latestSceneProf.sceneImages)
                    ? JSON.parse(JSON.stringify(latestSceneProf.sceneImages))
                    : [];
                  if (latestSceneProf.audienceProfile) {
                    ui.peDraft.audienceProfile = JSON.parse(JSON.stringify(latestSceneProf.audienceProfile));
                  }
                  ui.peSubTab = 'scenes';
                  render();
                }
              }
              if (fresh.status === 'done' && fresh.command === 'generate_image' && (!fresh.contextRefs || (!fresh.contextRefs.mode && (!fresh.contextRefs.contentType || fresh.contextRefs.contentType === 'card'))) && ui.peDraft && fresh.contextRefs && ui.peDraft.id === fresh.contextRefs.profileId) {
                var latestCardProf = getProfile(ui.peDraft.id);
                if (latestCardProf) {
                  ui.peDraft.imageSets = Array.isArray(latestCardProf.imageSets) ? JSON.parse(JSON.stringify(latestCardProf.imageSets)) : ui.peDraft.imageSets;
                  if (latestCardProf.activeImageSetId) ui.peDraft.activeImageSetId = latestCardProf.activeImageSetId;
                  hydrateDraftFromSets(ui.peDraft);
                  render();
                }
              }
              if (fresh.status === 'done' && fresh.contextRefs && fresh.contextRefs.mode === 'regenerate_slot' && ui.peDraft && ui.peDraft.id === fresh.contextRefs.profileId) {
                var latestProf = getProfile(ui.peDraft.id);
                if (latestProf && Array.isArray(latestProf.mainImages)) {
                  if (Array.isArray(latestProf.specs)) ui.peDraft.specs = JSON.parse(JSON.stringify(latestProf.specs));
                  if (Array.isArray(latestProf.imageSets)) ui.peDraft.imageSets = JSON.parse(JSON.stringify(latestProf.imageSets));
                  if (latestProf.activeImageSetId) ui.peDraft.activeImageSetId = latestProf.activeImageSetId;
                  hydrateDraftFromSets(ui.peDraft);
                  render();
                }
              }
              if (fresh.status === 'done' && fresh.contextRefs && fresh.contextRefs.mode === 'regenerate_note_slot' && ui.neDraft && ui.neDraft.id === fresh.contextRefs.noteId) {
                var latestNote = getNote(ui.neDraft.id);
                if (latestNote && Array.isArray(latestNote.images)) {
                  ui.neDraft.images = latestNote.images.slice();
                  if (Array.isArray(latestNote.liveMedia)) ui.neDraft.liveMedia = latestNote.liveMedia.map(function (m) { return Object.assign({}, m); });
                  ui.neDraft.hasLivePhoto = Boolean(latestNote.hasLivePhoto);
                  if (latestNote.lastGenConfig) ui.neDraft.lastGenConfig = Object.assign({}, latestNote.lastGenConfig);
                  if (latestNote.sceneLibraryId !== undefined) ui.neDraft.sceneLibraryId = latestNote.sceneLibraryId;
                  render();
                }
              }
              if (fresh.status === 'done' && fresh.contextRefs && (fresh.contextRefs.mode === 'regenerate_video' || fresh.contextRefs.mode === 'regenerate_video_cover') && ui.veDraft && ui.veDraft.id === fresh.contextRefs.videoId) {
                var latestVid = getVideo(ui.veDraft.id);
                if (latestVid) {
                  ui.veDraft.videoFile = latestVid.videoFile;
                  ui.veDraft.coverImage = latestVid.coverImage;
                  ui.veDraft.durationSec = latestVid.durationSec;
                  ui.veDraft.videoPrompt = latestVid.videoPrompt;
                  render();
                }
              }
            });
          } else if (fresh.status !== prevStatus || fresh.updatedAt !== prevUpdated || (fresh.logs || []).length !== prevLogLen) {
            render();
            var logBox = container.querySelector('#eaTaskLogBox');
            if (logBox) logBox.scrollTop = logBox.scrollHeight;
          }
        }).catch(function () {});
      }, 900);
    }

    function buildDraftSpecImagesMap(specs) {
      var map = {};
      (specs || []).forEach(function (sp) {
        if (!sp) return;
        var col = String(sp.color || '').trim();
        var img = String(sp.previewImg || '').trim();
        if (col && img && !map[col]) map[col] = img;
      });
      return map;
    }

    function ensureDraftImageSets(draft) {
      if (!draft) return [];
      if (!Array.isArray(draft.imageSets) || draft.imageSets.length === 0) {
        draft.imageSets = [{
          id: 'set_1',
          name: '套图1',
          mainImages: Array.isArray(draft.mainImages) ? draft.mainImages.slice() : [],
          mainVideo: String(draft.mainVideo || ''),
          mainVideoCover: String(draft.mainVideoCover || ''),
          disableMainVideo: false,
          detailImages: Array.isArray(draft.detailImages) ? draft.detailImages.slice() : [],
          specImages: buildDraftSpecImagesMap(draft.specs),
        }];
        draft.activeImageSetId = 'set_1';
      }
      draft.imageSets.forEach(function (s) {
        if (!Array.isArray(s.mainImages)) s.mainImages = [];
        if (!Array.isArray(s.detailImages)) s.detailImages = [];
        if (!s.specImages || typeof s.specImages !== 'object') s.specImages = {};
        s.mainVideo = String(s.mainVideo || '');
        s.mainVideoCover = String(s.mainVideoCover || '');
        s.disableMainVideo = s.mainVideo ? false : Boolean(s.disableMainVideo);
      });
      if (!draft.activeImageSetId || !draft.imageSets.some(function (s) { return s.id === draft.activeImageSetId; })) {
        draft.activeImageSetId = draft.imageSets[0].id;
      }
      return draft.imageSets;
    }

    function getActiveImageSet(draft) {
      var sets = ensureDraftImageSets(draft);
      return sets.find(function (s) { return s.id === draft.activeImageSetId; }) || sets[0] || null;
    }

    function resolveDraftSetMedia(draft) {
      var sets = ensureDraftImageSets(draft);
      var baseSet = sets[0];
      var activeSet = sets.find(function (s) { return s.id === draft.activeImageSetId; }) || baseSet;
      var isBase = !baseSet || !activeSet || activeSet.id === baseSet.id;

      var inheritMain = !isBase && activeSet.mainImages.length === 0 && baseSet.mainImages.length > 0;
      var mainImages = inheritMain ? baseSet.mainImages.slice() : activeSet.mainImages.slice();

      // Detail images live-mirror the active set's mainImages whenever not explicitly customized ([]).
      var detailFollowsMain = activeSet.detailImages.length === 0 && mainImages.length > 0;
      var inheritDetail = detailFollowsMain;
      var detailImages = detailFollowsMain ? mainImages.slice() : activeSet.detailImages.slice();

      var inheritVideo = !isBase && !activeSet.mainVideo && !activeSet.disableMainVideo && Boolean(baseSet.mainVideo);
      var mainVideo = activeSet.mainVideo
        ? activeSet.mainVideo
        : (inheritVideo ? baseSet.mainVideo : '');
      var mainVideoCover = activeSet.mainVideo
        ? activeSet.mainVideoCover
        : (inheritVideo ? baseSet.mainVideoCover : '');

      var specImages = isBase
        ? Object.assign({}, baseSet.specImages)
        : Object.assign({}, baseSet.specImages, activeSet.specImages);

      return {
        sets: sets,
        baseSet: baseSet,
        activeSet: activeSet,
        isBase: isBase,
        inheritMain: inheritMain,
        inheritDetail: inheritDetail,
        inheritVideo: inheritVideo,
        videoDisabled: !isBase && !activeSet.mainVideo && Boolean(activeSet.disableMainVideo),
        mainImages: mainImages,
        detailImages: detailImages,
        mainVideo: mainVideo,
        mainVideoCover: mainVideoCover,
        specImages: specImages,
      };
    }

    function hydrateDraftFromSets(draft) {
      if (!draft) return null;
      var resolved = resolveDraftSetMedia(draft);
      draft.activeImageSetId = resolved.activeSet.id;
      draft.mainImages = resolved.mainImages.slice();
      draft.mainVideo = resolved.mainVideo;
      draft.mainVideoCover = resolved.mainVideoCover;
      draft.detailImages = resolved.detailImages.slice();
      (draft.specs || []).forEach(function (sp) {
        sp.previewImg = resolved.specImages[sp.color] || '';
      });
      return resolved;
    }

    function switchDraftImageSet(draft, targetSetId) {
      if (!draft) return;
      var sets = ensureDraftImageSets(draft);
      if (draft.activeImageSetId === targetSetId) return;
      if (!sets.some(function (s) { return s.id === targetSetId; })) return;
      draft.activeImageSetId = targetSetId;
      hydrateDraftFromSets(draft);
      ui.peHeroIdx = 0;
      ui.pePreviewSource = draft.mainImages.length > 0 ? 'main' : (draft.mainVideo ? 'video' : 'main');
      ui.peRenamingSetId = null;
      render();
    }

    function addDraftImageSet(draft) {
      if (!draft) return;
      var sets = ensureDraftImageSets(draft);
      var baseName = (sets[0] && sets[0].name) || '套图1';
      var nextNum = sets.length + 1;
      while (sets.some(function (s) { return s.name === '套图' + nextNum; })) {
        nextNum += 1;
      }
      var newSet = {
        id: 'set_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 5),
        name: '套图' + nextNum,
        mainImages: [],
        mainVideo: '',
        mainVideoCover: '',
        disableMainVideo: false,
        detailImages: [],
        specImages: {},
      };
      sets.push(newSet);
      draft.activeImageSetId = newSet.id;
      hydrateDraftFromSets(draft);
      ui.peHeroIdx = 0;
      ui.pePreviewSource = 'main';
      ui.peSetPanelOpen = true;
      ui.peRenamingSetId = null;
      showToast('已添加「' + newSet.name + '」，未上传项默认沿用「' + baseName + '」');
      render();
    }

    function replaceDraftMediaImage(draft, kind, idx, savedName) {
      if (!draft || !savedName) return;
      var res = resolveDraftSetMedia(draft);
      var listKey = kind === 'detail' ? 'detailImages' : 'mainImages';
      var isInherit = kind === 'detail' ? res.inheritDetail : res.inheritMain;
      if (isInherit) {
        res.activeSet[listKey] = res[listKey].slice();
      }
      if (idx >= 0 && idx < res.activeSet[listKey].length) {
        res.activeSet[listKey][idx] = savedName;
      } else {
        res.activeSet[listKey].push(savedName);
      }
      hydrateDraftFromSets(draft);
      if (kind === 'main') {
        ui.peHeroIdx = Math.max(0, Math.min(idx, draft.mainImages.length - 1));
        ui.pePreviewSource = 'main';
      }
      showToast(kind === 'detail' ? ('已替换第 ' + (idx + 1) + ' 张详情图') : ('已替换第 ' + (idx + 1) + ' 张主图'));
      render();
    }

    function reorderDraftMedia(draft, kind, fromIdx, toIdx) {
      if (!draft || fromIdx === toIdx) return;
      var res = resolveDraftSetMedia(draft);
      var listKey = kind === 'detail' ? 'detailImages' : 'mainImages';
      var isInherit = kind === 'detail' ? res.inheritDetail : res.inheritMain;
      if (isInherit) {
        res.activeSet[listKey] = res[listKey].slice();
      }
      var arr = res.activeSet[listKey];
      if (fromIdx < 0 || fromIdx >= arr.length || toIdx < 0 || toIdx >= arr.length) return;
      var moved = arr.splice(fromIdx, 1)[0];
      arr.splice(toIdx, 0, moved);
      hydrateDraftFromSets(draft);
      if (kind === 'main') {
        ui.peHeroIdx = toIdx;
        ui.pePreviewSource = 'main';
      }
      showToast(kind === 'detail' ? '已调整详情图顺序' : '已调整主图顺序');
      render();
    }

    function deleteDraftImageSet(draft, setId) {
      if (!draft) return;
      var sets = ensureDraftImageSets(draft);
      if (sets.length <= 1) {
        showToast('至少保留 1 套商品图');
        return;
      }
      var idx = sets.findIndex(function (s) { return s.id === setId; });
      if (idx < 0) return;
      var prevSnapshot = JSON.parse(JSON.stringify(sets));
      var prevActiveId = draft.activeImageSetId;
      var removed = prevSnapshot[idx];
      var wasActive = prevActiveId === setId;

      // If deleting the base set (index 0), materialize inherited fields onto the new base set (index 1) first
      if (idx === 0 && sets.length > 1) {
        var nextBase = sets[1];
        var nextResolved = resolveDraftSetMedia(Object.assign({}, draft, { activeImageSetId: nextBase.id }));
        nextBase.mainImages = nextResolved.mainImages.slice();
        nextBase.detailImages = nextResolved.detailImages.slice();
        nextBase.mainVideo = nextResolved.mainVideo;
        nextBase.mainVideoCover = nextResolved.mainVideoCover;
        nextBase.disableMainVideo = false;
        nextBase.specImages = Object.assign({}, nextResolved.specImages);
      }

      sets.splice(idx, 1);
      if (wasActive) {
        var nextSet = sets[Math.min(idx, sets.length - 1)] || sets[0];
        draft.activeImageSetId = nextSet.id;
        ui.peHeroIdx = 0;
        ui.pePreviewSource = 'main';
      }
      hydrateDraftFromSets(draft);
      ui.peRenamingSetId = null;
      render();
      showToast('已删除「' + removed.name + '」', function () {
        if (!ui.peDraft || ui.peDraft.id !== draft.id) return;
        ui.peDraft.imageSets = prevSnapshot;
        ui.peDraft.activeImageSetId = prevActiveId;
        hydrateDraftFromSets(ui.peDraft);
        ui.peHeroIdx = 0;
        ui.pePreviewSource = 'main';
        render();
      });
    }

    function commitRenameSet(draft, setId, rawName) {
      if (!draft) { ui.peRenamingSetId = null; render(); return; }
      var sets = ensureDraftImageSets(draft);
      var target = sets.find(function (s) { return s.id === setId; });
      var clean = String(rawName || '').trim().slice(0, 24);
      if (target && clean) {
        target.name = clean;
      }
      ui.peRenamingSetId = null;
      render();
    }

    function openProductDetail(profileId, returnTab, douyinProductId, targetSetId) {
      var p = findProfileForRecord(profileId, douyinProductId);
      if (!p) {
        showToast('该记录关联的商品卡已从产品库删除，可点右侧 × 清理此条记录');
        return;
      }
      ui.activeProfileId = p.id;
      ui.returnTab = returnTab || ui.tab || 'assets';
      ui.peDraft = JSON.parse(JSON.stringify(p));
      if (!Array.isArray(ui.peDraft.styles)) {
        ui.peDraft.styles = ['极简风', '小众', '气质'];
      }
      if (targetSetId && Array.isArray(ui.peDraft.imageSets) && ui.peDraft.imageSets.some(function (s) { return s.id === targetSetId; })) {
        ui.peDraft.activeImageSetId = targetSetId;
      }
      hydrateDraftFromSets(ui.peDraft);
      ui.peHeroIdx = 0;
      ui.peSkuIdx = 0;
      ui.peSpecsExpanded = false;
      ui.pePreviewSource = 'main';
      ui.peSubTab = 'detail';
      ui.peSetPanelOpen = false;
      ui.peRenamingSetId = null;
      ui.page = 'product_detail';
      render();
    }

    function openNoteDetail(noteId, returnTab, douyinNoteId, initLiveMode) {
      var n = getNote(noteId, douyinNoteId);
      if (!n) { showToast('该记录关联的带货图文已删除，可点右侧 × 清理此条记录'); return; }
      ui.activeNoteId = n.id;
      ui.returnTab = returnTab || ui.tab || 'launch';
      ui.neDraft = JSON.parse(JSON.stringify(n));
      ui.neHeroIdx = 0;
      ui.neLiveMode = initLiveMode === 'image' ? 'image' : 'live';
      ui.page = 'note_detail';
      render();
    }

    function openNoteGenModal(profileId, extraOpts) {
      var fp = getProfile(profileId) || (ui.data && ui.data.baseProfiles[0]) || null;
      var opts = extraOpts || {};
      openTaskModal({
        command: 'generate_image',
        heading: opts.heading || '生成带货图文',
        badge: fp ? ('图文 · ' + (fp.shortTitle || fp.title)) : '带货图文',
        profileId: fp ? fp.id : undefined,
        prompt: opts.prompt || ('围绕「' + (fp ? (fp.shortTitle || fp.title) : '商品') + '」按真人手机实拍 UGC 视角创作 3:4 种草带货图文，强电商意图并自然引导左下角商品卡'),
        contextRefs: Object.assign({
          contentType: 'note',
          paradigm: '开箱实测',
          imageMode: 'ai_ugc',
          aspectRatio: '3:4',
        }, opts.contextRefs || {}),
      });
    }

    function openVideoDetail(videoId, returnTab, douyinVideoId) {
      var v = getVideo(videoId, douyinVideoId);
      if (!v) { showToast('该记录关联的带货视频已删除，可点右侧 × 清理此条记录'); return; }
      ui.activeVideoId = v.id;
      ui.returnTab = returnTab || ui.tab || 'launch';
      ui.veDraft = JSON.parse(JSON.stringify(v));
      ui.vePreviewSource = 'video';
      ui.page = 'video_detail';
      render();
    }

    function openVideoGenModal(profileId, extraOpts) {
      var fp = getProfile(profileId) || (ui.data && ui.data.baseProfiles[0]) || null;
      var opts = extraOpts || {};
      openTaskModal({
        command: 'generate_image',
        heading: opts.heading || '生成带货视频',
        badge: fp ? ('视频 · ' + (fp.shortTitle || fp.title)) : '带货视频',
        profileId: fp ? fp.id : undefined,
        prompt: opts.prompt || ('围绕「' + (fp ? (fp.shortTitle || fp.title) : '商品') + '」以真人手机手持实拍 UGC 视角生成 9:16 竖屏开箱上手带货视频，突出主体外观与卖点并自然引导左下角商品卡'),
        contextRefs: Object.assign({
          contentType: 'video',
          paradigm: '开箱上手',
          videoMode: 'ai_seedance',
          imageEditMode: 'copy_only',
          durationSec: 5,
          aspectRatio: '9:16',
        }, opts.contextRefs || {}),
      });
    }


    function getMatchingCopyOptions(d, profileId, carrierType) {
      var out = [];
      var prof = profileId ? getProfile(profileId) : null;
      var scStatsMap = (d && d.profileSceneStats) || {};
      // 唯一实验单位：商品下的「人群选题 × 卖点植入」组合（物理场景图降级为背景素材位）
      if (prof && Array.isArray(prof.sceneImages)) {
        prof.sceneImages.forEach(function (sc) {
          if (!sc || !sc.id) return;
          var vars = Array.isArray(sc.variants) ? sc.variants : [];
          var topicTag = sc.topic || sc.scene || '';
          var spTag = sc.sellingPoint || (Array.isArray(prof.sellingPoints) && prof.sellingPoints[0]) || '';
          var winStat = scStatsMap[prof.id + '::' + sc.id] || null;
          var winPrefix = winStat ? ('🔥GPM¥' + Number(winStat.maxGpm || 0).toFixed(0) + ' · ') : '';
          var hasBgImg = Boolean(sc.image || sc.bgSceneRefId);
          vars.forEach(function (v) {
            var val = 'scene::' + sc.id + '::' + v.id;
            var imgTag = hasBgImg ? ' [含背景图]' : '';
            var label = winPrefix + String(topicTag).slice(0, 16) + (spTag ? (' × ' + spTag) : '') + ' · ' + v.name + imgTag;
            var preview = '';
            var optTitle = '';
            var optSub = '';
            if (carrierType === 'card') {
              var hero = v.productCard && Array.isArray(v.productCard.fabeSlides) && v.productCard.fabeSlides[0]
                ? (v.productCard.fabeSlides[0].lines || []).join(' / ')
                : '';
              optTitle = (v.productCard && v.productCard.title) || (prof.title || '');
              optSub = hero || (spTag ? ('核心卖点：' + spTag) : '');
              preview = 'FABE首图：' + (hero || optTitle) + (hasBgImg ? ' · 自动锁定背景图' : '');
            } else if (carrierType === 'note') {
              optTitle = (v.graphicNote && v.graphicNote.title) || topicTag || '';
              var nTags = (v.graphicNote && Array.isArray(v.graphicNote.hashtags)) ? v.graphicNote.hashtags.slice(0, 4).map(function (h) { return '#' + h; }).join(' ') : '';
              var nCover = ((v.graphicNote && v.graphicNote.coverLines) || []).join(' / ');
              optSub = [nCover, nTags].filter(Boolean).join(' · ');
              preview = 'KOC图文封面：' + nCover + (hasBgImg ? ' · 自动锁定背景图' : '');
            } else {
              optTitle = (v.shortVideo && v.shortVideo.title) || topicTag || '';
              var vCover = ((v.shortVideo && v.shortVideo.coverLines) || []).join(' / ');
              optSub = vCover || (spTag ? ('核心卖点：' + spTag) : '');
              preview = 'KOC视频封面：' + vCover + (hasBgImg ? ' · 自动锁定背景图' : '');
            }
            out.push({
              value: val,
              kind: 'scene',
              sceneId: sc.id,
              variantId: v.id,
              sceneLibraryId: sc.sceneLibraryId || '',
              topic: topicTag,
              sellingPoint: spTag,
              variantName: v.name || '',
              title: optTitle,
              subtitle: optSub,
              label: label,
              preview: preview,
            });
          });
        });
      }
      return out;
    }

    function syncModalCopySelection() {}

    function openTaskModal(opts) {
      var cmd = opts.command || 'generate_image';
      // 入口若携带已删除/隐藏平台的旧 profileId，统一回退到当前可见商品，避免派发“已删除商品”任务
      var fallbackProfId = (ui.data && Array.isArray(ui.data.baseProfiles) && ui.data.baseProfiles[0] && ui.data.baseProfiles[0].id) || '';
      if (opts.profileId && !getProfile(opts.profileId)) {
        opts = Object.assign({}, opts, { profileId: fallbackProfId });
      }
      if (opts.contextRefs && opts.contextRefs.profileId && !getProfile(opts.contextRefs.profileId)) {
        opts = Object.assign({}, opts, {
          contextRefs: Object.assign({}, opts.contextRefs, { profileId: fallbackProfId }),
        });
      }
      var chips = opts.chips || [];
      if (!chips.length && ui.data) {
        if (cmd === 'publish_product') {
          var qIds = opts.contextRefs && Array.isArray(opts.contextRefs.queueIds) ? opts.contextRefs.queueIds : null;
          var targetPubItems = qIds
            ? qIds.map(function (id) { return ui.data.queue.find(function (q) { return q.id === id; }); }).filter(Boolean)
            : ui.data.queue.filter(function (q) { return q.checked && q.publishStatus !== 'published' && q.publishStatus !== 'pending_claim'; });
          var pubBatch = describeQueueBatch(targetPubItems);
          chips = [{ key: 'queue', type: 'profile', label: '待发队列: ' + pubBatch.summary }];
        } else if (cmd === 'fetch_metrics') {
          var fCt = (opts.contextRefs && opts.contextRefs.contentType) || 'all';
          var liveItems = ui.data.raceMetrics.filter(function (r) {
            return r.status !== '已下架' && (fCt === 'all' || getItemContentType(r) === fCt);
          });
          var fLbl = fCt === 'note' ? '在投带货图文' : (fCt === 'video' ? '在投带货视频' : (fCt === 'card' ? '在投商品卡' : '在投作品'));
          chips = [{ key: 'race', type: 'profile', label: '监控范围: ' + liveItems.length + ' 条' + fLbl }];
        } else if (cmd === 'delist_product') {
          var dCt = (opts.contextRefs && opts.contextRefs.contentType) || 'all';
          var canItems = ui.data.raceMetrics.filter(function (r) {
            return r.canDelist && (dCt === 'all' || getItemContentType(r) === dCt);
          });
          var dLbl = dCt === 'note' ? '可清理图文' : (dCt === 'video' ? '可清理视频' : (dCt === 'card' ? '可下架副卡' : '可清理作品'));
          chips = [{ key: 'zero', type: 'negative', label: dLbl + ': ' + canItems.length + ' 条（≥' + ui.data.quota.cleanDays + '天零曝光/零播放）' }];
        } else {
          var p = getProfile(opts.profileId || (ui.data.baseProfiles[0] && ui.data.baseProfiles[0].id));
          if (p) chips.push({ key: 'profile', type: 'profile', id: p.id, label: '商品: ' + (p.shortTitle || p.title) + ' (' + p.code + ')' });
        }
      }

      // If reopening an existing task that already has a live DSH session, open the embedded React session modal directly!
      if (opts.existingTask && opts.existingTask.sessionId && dshBridge && dshBridge.canRunAgent()) {
        dshBridge.openExistingSessionModal({
          task: opts.existingTask,
          command: cmd,
          heading: opts.heading || '任务执行会话',
          badge: opts.badge || opts.existingTask.taskId,
          onStateChange: loadState,
          onNavigateTab: function (targetTab) { ui.page = 'tabs'; ui.tab = targetTab; loadState(); },
          onOpenProfile: function (pid) { openProductDetail(pid, 'launch'); },
        });
        return;
      }

      var initRefs = Object.assign(
        cmd === 'generate_image' ? { imageScope: 'all', imageEditMode: 'copy_only', jimengModel: '', jimengResolution: ui.jimengMeta.defaultResolution || '1.5k' } : {},
        opts.contextRefs || {},
      );
      var initProfObj = null;
      var initWizStep = 1;
      var initWizTopic = null;
      var initWizCopy = { title: '', coverLinesText: '', body: '', script: '', hashtagsText: '', visualSuggestion: '' };
      var initBaseImages = [];

      function collectBaseImgCandidates(prof) {
        var outImgs = [];
        var seenImgs = {};
        if (!prof) return outImgs;
        var baseMains = (Array.isArray(prof.imageSets) && prof.imageSets[0] && Array.isArray(prof.imageSets[0].mainImages) && prof.imageSets[0].mainImages.length)
          ? prof.imageSets[0].mainImages
          : (Array.isArray(prof.mainImages) ? prof.mainImages : []);
        baseMains.forEach(function (fn, idx) {
          if (fn && !seenImgs[fn]) {
            seenImgs[fn] = true;
            outImgs.push({ filename: fn, label: '主图' + (idx + 1) });
          }
        });
        (prof.specs || []).forEach(function (sp) {
          if (sp && sp.previewImg && !seenImgs[sp.previewImg]) {
            seenImgs[sp.previewImg] = true;
            outImgs.push({ filename: sp.previewImg, label: (sp.color || 'SKU图').slice(0, 6) });
          }
        });
        return outImgs;
      }

      if (cmd === 'generate_image' && !opts.existingTask && (!initRefs.mode || initRefs.mode === 'regenerate_note_slot')) {
        var initPid = initRefs.profileId || ((chips.find(function (c) { return c.type === 'profile' && c.id; }) || {}).id) || '';
        initProfObj = getProfile(initPid);
        var initCt = initRefs.contentType === 'video' ? 'video' : (initRefs.contentType === 'note' ? 'note' : 'card');
        var allBaseCands = collectBaseImgCandidates(initProfObj);
        if (allBaseCands.length > 0) {
          initBaseImages = allBaseCands.slice(0, initCt === 'note' ? Math.min(4, allBaseCands.length) : allBaseCands.length).map(function (x) { return x.filename; });
        }
        // Default pick best real-shot scene if caller didn't force reuse_set / copy_only
        var hasExplicitReuse = (initCt === 'note' && opts.contextRefs && opts.contextRefs.imageMode === 'reuse_set')
          || (initCt === 'video' && opts.contextRefs && opts.contextRefs.videoMode === 'reuse_main_video');
        if (!initRefs.sceneImageId && !hasExplicitReuse) {
          var libList = (ui.data && Array.isArray(ui.data.sceneLibrary))
            ? ui.data.sceneLibrary.filter(function (s) { return s && s.image && s.assetKind !== 'pain' && s.assetKind !== 'hand'; }).slice().sort(function (a, b) {
              var ra = a.source === 'real_shot' ? 1 : 0;
              var rb = b.source === 'real_shot' ? 1 : 0;
              if (rb !== ra) return rb - ra;
              return (Number(b.orders || 0) * 1000 + Number(b.exposure || 0)) - (Number(a.orders || 0) * 1000 + Number(a.exposure || 0));
            })
            : [];
          var profScList = (initProfObj && Array.isArray(initProfObj.sceneImages))
            ? initProfObj.sceneImages.filter(function (s) { return s && s.image; })
            : [];
          var bestInitScene = libList[0] || profScList[0] || null;
          if (bestInitScene) {
            initRefs.sceneImageId = bestInitScene.id;
            initRefs.imageEditMode = 'bg_only';
            if (initCt === 'note' && !(opts.contextRefs && opts.contextRefs.imageMode)) {
              initRefs.imageMode = 'cover_only';
            }
          } else if (initCt === 'note' && !(opts.contextRefs && opts.contextRefs.imageMode)) {
            initRefs.imageMode = 'cover_only';
          }
        }
        // 统一复刻窗口：支持「爆款案例(viralRefId)」、「已生成图文(sourceNoteId)」、「素材库单条(sourceMediaItem)」与「商品档案(sourceProfileId/默认)」
        var refCaseObj = initRefs.viralRefId ? getViral(initRefs.viralRefId) : null;
        var srcNoteObj = initRefs.sourceNoteId
          ? ((ui.data && Array.isArray(ui.data.graphicNotes)) ? ui.data.graphicNotes.find(function (gn) { return gn && gn.id === initRefs.sourceNoteId; }) : null)
          : null;
        var srcMediaObj = (initRefs.sourceMediaItem && typeof initRefs.sourceMediaItem === 'object') ? initRefs.sourceMediaItem : null;
        var initReplicateSlides = [];
        var initPreviewIdx = 0;
        if (srcMediaObj) {
          var mIsLive = srcMediaObj.mediaType === 'live';
          var mIsVid = srcMediaObj.mediaType === 'video';
          initReplicateSlides = [{
            image: srcMediaObj.image || '',
            video: srcMediaObj.video || '',
            pvtZip: srcMediaObj.pvtZip || '',
            isLive: mIsLive,
            selected: true,
          }];
          initRefs.sceneId = '';
          initRefs.variantId = '';
          initRefs.isReplicateModal = true;
          initRefs.allowCarrierSwitch = false;
          initRefs.preserveCaseCopy = true;
          initRefs.skipPlanning = true;
          initRefs.contentType = 'note';
          initRefs.enableLivePhoto = true;
          initRefs.livePhotoMode = 'ai';
          initRefs.replicateOutputMode = 'live';
          initRefs.liveReplicateEditMode = 'bg_only';
          initRefs.jimengVideoModel = 'dreamina_seedance_40_vision';
          initRefs.jimengVideoResolution = '720p';
          initRefs.enableUnlimited = true;
          initRefs.aspectRatio = mIsVid ? '9:16' : '3:4';
          if (!(opts.contextRefs && opts.contextRefs.noteType)) initRefs.noteType = 'organic';
          initWizCopy.title = String(srcMediaObj.title || (initProfObj && (initProfObj.shortTitle || initProfObj.title)) || '').trim();
          initWizCopy.body = '';
          initWizCopy.hashtagsText = Array.isArray(srcMediaObj.tags)
            ? srcMediaObj.tags.filter(Boolean).map(function (h) { return '#' + String(h).replace(/^#/, ''); }).join(' ')
            : '';
          initWizCopy.coverLinesText = '';
          initWizCopy.coverStyle = 'xhs_note';
          initRefs.coverStyle = 'xhs_note';
        } else if (refCaseObj || srcNoteObj) {
          var repSrc = srcNoteObj || refCaseObj;
          var isRegenSingleLive = Boolean(srcNoteObj && initRefs.mode === 'regenerate_note_slot');
          var rawLiveList = Array.isArray(repSrc.liveMedia) ? repSrc.liveMedia.filter(function (x) { return x && (x.image || x.video); }) : [];
          var targetSelIdx = isRegenSingleLive ? Math.max(0, Number(initRefs.slotIndex || 0)) : 0;
          if (rawLiveList.length > 0) {
            targetSelIdx = Math.min(targetSelIdx, rawLiveList.length - 1);
            initReplicateSlides = rawLiveList.slice(0, 9).map(function (x, idx) {
              return { image: x.image || '', video: x.video || '', pvtZip: x.pvtZip || '', isLive: Boolean(x.video || x.isLive), selected: idx === targetSelIdx };
            });
          } else {
            var repImgArr = (Array.isArray(repSrc.images) ? repSrc.images : []).filter(Boolean).slice(0, 9);
            targetSelIdx = Math.min(targetSelIdx, Math.max(0, repImgArr.length - 1));
            initReplicateSlides = repImgArr.map(function (im, idx) {
              return { image: im, video: '', pvtZip: '', isLive: false, selected: idx === targetSelIdx };
            });
          }
          initPreviewIdx = targetSelIdx;
          var repHasLive = Boolean(repSrc.hasLivePhoto || initReplicateSlides.some(function (s) { return s.video || s.isLive; }));
          var prevNoteCfg = (srcNoteObj && srcNoteObj.lastGenConfig && typeof srcNoteObj.lastGenConfig === 'object') ? srcNoteObj.lastGenConfig : {};
          var inheritedSceneId = String(prevNoteCfg.sceneImageId || (srcNoteObj && srcNoteObj.sceneLibraryId) || '').trim();
          var inheritedHandId = String(prevNoteCfg.handImageId || '').trim();
          var inheritedEditMode = (prevNoteCfg.liveReplicateEditMode === 'bg_only' || prevNoteCfg.liveReplicateEditMode === 'hand_only' || prevNoteCfg.liveReplicateEditMode === 'product_only')
            ? prevNoteCfg.liveReplicateEditMode
            : (inheritedSceneId ? 'bg_only' : 'product_only');
          var inheritedOutMode = 'live';
          initRefs.sceneId = '';
          initRefs.variantId = '';
          initRefs.isReplicateModal = true;
          initRefs.allowCarrierSwitch = false;
          initRefs.preserveCaseCopy = true;
          initRefs.skipPlanning = true;
          initRefs.enableLivePhoto = inheritedOutMode === 'live';
          initRefs.livePhotoMode = inheritedOutMode === 'live' ? 'ai' : 'free';
          initRefs.replicateOutputMode = inheritedOutMode;
          initRefs.liveReplicateEditMode = inheritedEditMode;
          if (inheritedSceneId) initRefs.sceneImageId = inheritedSceneId;
          if (inheritedHandId) initRefs.handImageId = inheritedHandId;
          initRefs.jimengVideoModel = prevNoteCfg.jimengVideoModel || 'dreamina_seedance_40_vision';
          initRefs.jimengVideoResolution = prevNoteCfg.jimengVideoResolution || '720p';
          initRefs.enableUnlimited = prevNoteCfg.enableUnlimited !== undefined ? Boolean(prevNoteCfg.enableUnlimited) : true;
          if (prevNoteCfg.jimengModel) initRefs.jimengModel = prevNoteCfg.jimengModel;
          if (prevNoteCfg.jimengResolution) initRefs.jimengResolution = prevNoteCfg.jimengResolution;
          if (prevNoteCfg.liveMotionPrompt) initRefs.liveMotionPrompt = prevNoteCfg.liveMotionPrompt;
          if (Array.isArray(prevNoteCfg.selectedBaseImages) && prevNoteCfg.selectedBaseImages.length > 0) {
            initBaseImages = prevNoteCfg.selectedBaseImages.slice();
            initRefs.selectedBaseImages = prevNoteCfg.selectedBaseImages.slice();
          }
          if (!(opts.contextRefs && opts.contextRefs.noteType)) initRefs.noteType = (srcNoteObj && srcNoteObj.noteType) || 'organic';
          initWizCopy.title = String(repSrc.title || '').trim();
          initWizCopy.body = String(repSrc.body || '').trim();
          initWizCopy.hashtagsText = Array.isArray(repSrc.hashtags)
            ? repSrc.hashtags.filter(Boolean).map(function (h) { return '#' + String(h).replace(/^#/, ''); }).join(' ')
            : '';
          initWizCopy.coverLinesText = '';
          initWizCopy.coverStyle = prevNoteCfg.coverStyle || 'xhs_note';
          initRefs.coverStyle = prevNoteCfg.coverStyle || 'xhs_note';
        } else if (initProfObj) {
          var profImgs = Array.isArray(initProfObj.mainImages) ? initProfObj.mainImages.filter(Boolean) : [];
          initReplicateSlides = profImgs.slice(0, 9).map(function (im, idx) {
            return {
              image: im,
              video: (idx === 0 && initProfObj.mainVideo) ? initProfObj.mainVideo : '',
              pvtZip: '',
              isLive: false,
              selected: idx === 0,
            };
          });
          initRefs.sceneId = '';
          initRefs.variantId = '';
          initRefs.isReplicateModal = true;
          initRefs.allowCarrierSwitch = false;
          initRefs.preserveCaseCopy = true;
          initRefs.skipPlanning = true;
          initRefs.contentType = 'note';
          initRefs.replicateOutputMode = 'live';
          initRefs.enableLivePhoto = true;
          initRefs.livePhotoMode = 'ai';
          initRefs.liveReplicateEditMode = 'bg_only';
          initRefs.jimengVideoModel = 'dreamina_seedance_40_vision';
          initRefs.jimengVideoResolution = '720p';
          initRefs.enableUnlimited = true;
          initRefs.aspectRatio = initCt === 'card' ? '1:1' : (initCt === 'video' ? '9:16' : '3:4');
          if (!(opts.contextRefs && opts.contextRefs.noteType)) initRefs.noteType = 'organic';
          initWizCopy.title = String(initProfObj.title || initProfObj.shortTitle || '').trim();
          initWizCopy.body = (Array.isArray(initProfObj.sellingPoints) && initProfObj.sellingPoints.length)
            ? initProfObj.sellingPoints.join('，')
            : '';
          initWizCopy.hashtagsText = '';
          initWizCopy.coverLinesText = '';
          initWizCopy.coverStyle = 'xhs_note';
          initRefs.coverStyle = 'xhs_note';
        } else if (false) {
          var preSc = (initRefs.sceneId
            ? (initProfObj.sceneImages || []).find(function (s) { return s && s.id === initRefs.sceneId; })
            : (initProfObj.sceneImages || [])[0]) || null;
          if (preSc) {
            initRefs.sceneId = preSc.id;
            initWizTopic = {
              sceneId: preSc.id,
              topic: preSc.topic || preSc.scene || '',
              funnelTier: preSc.funnelTier || '',
              angleTag: preSc.angleTag || '',
              painTrigger: preSc.painTrigger || '',
              conversionHook: preSc.conversionHook || '',
              sellingPoint: preSc.sellingPoint || '',
              hookReason: preSc.kocAngle || preSc.painPoint || '',
              visualSuggestion: preSc.visualSuggestion || '',
            };
            var preVars = Array.isArray(preSc.variants) ? preSc.variants : [];
            var preVar = (initRefs.variantId ? preVars.find(function (v) { return v.id === initRefs.variantId; }) : null)
              || preVars.find(function (v) { return v.id === preSc.activeVariantId; })
              || preVars[0]
              || null;
            if (preVar) {
              initRefs.variantId = preVar.id;
              if (initCt === 'card' && preVar.productCard) {
                initWizCopy.title = preVar.productCard.title || '';
                var c0 = preVar.productCard.fabeSlides && preVar.productCard.fabeSlides[0];
                initWizCopy.coverLinesText = c0 && Array.isArray(c0.lines) ? c0.lines.join('\n') : '';
                initWizCopy.fabeSlides = Array.isArray(preVar.productCard.fabeSlides) ? preVar.productCard.fabeSlides : [];
                initWizCopy.slidePlan = Array.isArray(preVar.productCard.slidePlan) ? preVar.productCard.slidePlan : [];
                initWizCopy.scenePreference = preVar.productCard.scenePreference || null;
              } else if (initCt === 'video' && preVar.shortVideo) {
                initWizCopy.title = preVar.shortVideo.title || '';
                initWizCopy.coverLinesText = Array.isArray(preVar.shortVideo.coverLines) ? preVar.shortVideo.coverLines.join('\n') : '';
                initWizCopy.script = preVar.shortVideo.script || preVar.shortVideo.body || '';
                initWizCopy.body = preVar.shortVideo.body || '';
                initWizCopy.hashtagsText = Array.isArray(preVar.shortVideo.hashtags) ? preVar.shortVideo.hashtags.map(function (h) { return '#' + h; }).join(' ') : '';
                initWizCopy.slidePlan = Array.isArray(preVar.shortVideo.slidePlan) ? preVar.shortVideo.slidePlan : [];
                initWizCopy.scenePreference = preVar.shortVideo.scenePreference || null;
              } else if (preVar.graphicNote) {
                initWizCopy.title = preVar.graphicNote.title || '';
                initWizCopy.coverStyle = preVar.graphicNote.coverStyle || preSc.coverStyle || '';
                initWizCopy.coverLinesText = Array.isArray(preVar.graphicNote.coverLines) ? preVar.graphicNote.coverLines.join('\n') : '';
                initWizCopy.tierRows = Array.isArray(preVar.graphicNote.tierRows) ? preVar.graphicNote.tierRows : [];
                initWizCopy.slideCopies = Array.isArray(preVar.graphicNote.slideCopies) ? preVar.graphicNote.slideCopies : [];
                initWizCopy.body = preVar.graphicNote.body || '';
                initWizCopy.hashtagsText = Array.isArray(preVar.graphicNote.hashtags) ? preVar.graphicNote.hashtags.map(function (h) { return '#' + h; }).join(' ') : '';
                initWizCopy.slidePlan = Array.isArray(preVar.graphicNote.slidePlan) ? preVar.graphicNote.slidePlan : [];
                initWizCopy.scenePreference = preVar.graphicNote.scenePreference || null;
                if (initWizCopy.coverStyle) initRefs.coverStyle = initWizCopy.coverStyle;
                if (Array.isArray(initWizCopy.tierRows) && initWizCopy.tierRows.length > 0) initRefs.tierRows = initWizCopy.tierRows.slice();
                if (initCt === 'note' && !(opts.contextRefs && opts.contextRefs.noteType) && !initRefs.parentWinnerRaceId) {
                  var isWideTrafficTopic = preSc.funnelTier === '大盘破圈'
                    || /从夯到拉|配色|合集|红黑榜|颜值|氛围|反差|吐槽|凡尔赛|多色|PK|脆皮|血泪|惨状|微剧/.test(String(preSc.angleTag || ''));
                  if (isWideTrafficTopic) initRefs.noteType = 'organic';
                }
                if (initCt === 'note' && initWizCopy.coverStyle === 'clean' && !String(initWizCopy.coverLinesText || '').trim() && !(opts.contextRefs && opts.contextRefs.imageMode) && !initRefs.sceneImageId) {
                  initRefs.imageMode = 'reuse_set';
                }
              }
              initWizCopy.visualSuggestion = preSc.visualSuggestion || '';
            }
            if (Array.isArray(preSc.matchedImages) && preSc.matchedImages.length > 0 && !(opts.contextRefs && opts.contextRefs.selectedBaseImages)) {
              initBaseImages = initCt === 'card'
                ? preSc.matchedImages.filter(function (fn) {
                  var libPain = (ui.data && Array.isArray(ui.data.sceneLibrary))
                    ? ui.data.sceneLibrary.some(function (x) { return x && x.assetKind === 'pain' && x.image === fn; })
                    : false;
                  return !libPain;
                })
                : preSc.matchedImages.slice();
              if (initBaseImages.length > 0) initRefs.selectedBaseImages = initBaseImages.slice();
            }
            if (preSc.coverRole && !initRefs.coverRole) initRefs.coverRole = preSc.coverRole;
            if (preSc.sceneLibraryId && !initRefs.sceneImageId && !hasExplicitReuse) {
              var preLibSc = (ui.data && Array.isArray(ui.data.sceneLibrary))
                ? ui.data.sceneLibrary.find(function (x) { return x && x.id === preSc.sceneLibraryId && x.assetKind !== 'pain'; })
                : null;
              if (preLibSc) initRefs.sceneImageId = preLibSc.id;
            }
            initWizStep = 3;
          }
        }
        if (opts.startStep) initWizStep = opts.startStep;
      }

      ui.taskModal = {
        command: cmd,
        heading: opts.heading || '执行任务',
        badge: opts.badge || '',
        prompt: opts.prompt || '',
        chips: chips,
        showRule: false,
        showAdvanced: false,
        showLogs: false,
        logsToggled: false,
        sceneUserPicked: Boolean(opts.contextRefs && opts.contextRefs.sceneImageId),
        wizStep: initWizStep,          // 1: 选题 | 2: 文案 | 3: 配图 | (dispatched = 4: 生图)
        wizDirection: '',
        wizCustomTopic: '',
        wizLoadingTopics: false,
        wizLoadingCopy: false,
        wizTopics: [],
        wizSelectedTopic: initWizTopic,
        wizCopy: initWizCopy,
        wizFallback: null,
        wizSelectedBaseImages: initBaseImages,
        wizReplicateSlides: (typeof initReplicateSlides !== 'undefined' && Array.isArray(initReplicateSlides)) ? initReplicateSlides : [],
        wizRepPreviewMode: 'live',
        wizPreviewIdx: (typeof initPreviewIdx === 'number' && initPreviewIdx >= 0) ? initPreviewIdx : 0,
        wizMediaDrawer: '',
        wizMatchResult: null,
        wizModelTag: '',
        contextRefs: initRefs,
        task: opts.existingTask || null,
        error: '',
        launching: false,
        promptHint: '',
        promptEditedByUser: false,
        previewLoadedPrompt: '',
      };
      render();
      if (!opts.existingTask) {
        setTimeout(function () {
          var ta = container.querySelector('#eaTaskPromptInput');
          if (ta) autoResizeComposer(ta);
        }, 0);
      }
      if (cmd === 'generate_image' && !opts.existingTask) {
        loadJimengMeta(false);
        if (!initRefs.mode && !initRefs.isReplicateModal) {
          runWizardAutoMatch(ui.taskModal, { forceScene: !ui.taskModal.sceneUserPicked });
          if (initWizTopic && initWizTopic.topic && !String(initWizCopy.title || '').trim()) {
            runWizardAiCopy(ui.taskModal);
          }
        } else if (initRefs.mode && !initRefs.isReplicateModal) {
          refreshModalPromptPreview();
        }
      }
      if (opts.existingTask && (opts.existingTask.status === 'pending' || opts.existingTask.status === 'running' || opts.existingTask.status === 'waiting_auth')) {
        pollActiveTask(opts.existingTask.taskId);
      }
    }

    function buildProfileScenesSig(prof) {
      if (!prof || !Array.isArray(prof.sceneImages)) return '';
      return JSON.stringify(prof.sceneImages.map(function (s) {
        return {
          id: s && s.id,
          topic: s && s.topic,
          vars: (Array.isArray(s && s.variants) ? s.variants : []).map(function (v) {
            return [
              v && v.id,
              v && v.productCard && v.productCard.title,
              v && v.graphicNote && v.graphicNote.title,
              v && v.graphicNote && v.graphicNote.body,
              v && v.shortVideo && v.shortVideo.title,
              v && v.shortVideo && v.shortVideo.script,
              v && v.updatedAt,
            ];
          }),
        };
      }));
    }

    function syncWizardStateFromStore(m, silent) {
      if (!m || m.command !== 'generate_image' || m.task || !ui.data) return false;
      var pChip = (m.chips || []).find(function (c) { return c.type === 'profile' && c.id; });
      var pid = (m.contextRefs && m.contextRefs.profileId) || (pChip && pChip.id) || (ui.data.baseProfiles[0] && ui.data.baseProfiles[0].id) || '';
      var prof = getProfile(pid);
      if (!prof || !Array.isArray(prof.sceneImages)) return false;
      var ct = (m.contextRefs && m.contextRefs.contentType === 'video') ? 'video' : ((m.contextRefs && m.contextRefs.contentType === 'card') ? 'card' : 'note');
      var updated = false;

      if (m.wizStep === 1) {
        var latestSc = prof.sceneImages[0] || null;
        if (latestSc && latestSc.topic) {
          var prevIds = (m.wizBaselineSceneIds || []);
          var hasNew = prevIds.length > 0 && prof.sceneImages.some(function (s) { return s && prevIds.indexOf(s.id) < 0; });
          if (hasNew || !m.wizSelectedTopic) {
            m.wizSelectedTopic = {
              sceneId: latestSc.id,
              topic: latestSc.topic || latestSc.scene || '',
              funnelTier: latestSc.funnelTier || '',
              angleTag: latestSc.angleTag || '',
              painTrigger: latestSc.painTrigger || '',
              conversionHook: latestSc.conversionHook || '',
              sellingPoint: latestSc.sellingPoint || '',
              hookReason: latestSc.kocAngle || latestSc.painPoint || '',
              visualSuggestion: latestSc.visualSuggestion || '',
            };
            m.contextRefs = m.contextRefs || {};
            m.contextRefs.sceneId = latestSc.id;
            m.wizFallback = null;
            updated = true;
          }
        }
      } else {
        var selId = (m.wizSelectedTopic && m.wizSelectedTopic.sceneId) || (m.contextRefs && m.contextRefs.sceneId) || '';
        var selTitle = String((m.wizSelectedTopic && m.wizSelectedTopic.topic) || m.wizCustomTopic || '').trim();
        var hitSc = (selId ? prof.sceneImages.find(function (s) { return s && s.id === selId; }) : null)
          || (selTitle ? prof.sceneImages.find(function (s) { return s && (s.topic === selTitle || s.scene === selTitle); }) : null);
        if (hitSc) {
          var prevTitle = String((m.wizCopy && m.wizCopy.title) || '').trim();
          hydrateWizCopyFromScene(m, hitSc, ct);
          var nextTitle = String((m.wizCopy && m.wizCopy.title) || '').trim();
          if (nextTitle) {
            m.contextRefs = m.contextRefs || {};
            m.contextRefs.sceneId = hitSc.id;
            if (m.wizSelectedTopic) m.wizSelectedTopic.sceneId = hitSc.id;
            m.wizFallback = null;
            if (nextTitle !== prevTitle) updated = true;
          }
        }
      }
      render();
      if (updated) {
        refreshModalPromptPreview();
        if (!silent) showToast(m.wizStep === 1 ? '✓ 已自动同步 Agent 策划的新选题' : '✓ 已自动同步 Agent 生成的文案');
      }
      return updated;
    }

    function launchWizardAgentFallback(fallbackInfo) {
      if (!fallbackInfo || !fallbackInfo.agentPrompt) return;
      if (!dshBridge || !dshBridge.canRunAgent()) {
        showToast('当前环境无 DeepSeek Harness Agent，请按上方提示在 DSH 中运行');
        return;
      }
      var m = ui.taskModal;
      var pChip = m && (m.chips || []).find(function (c) { return c.type === 'profile' && c.id; });
      var pid = (m && m.contextRefs && m.contextRefs.profileId)
        || (pChip && pChip.id)
        || (ui.data && ui.data.baseProfiles[0] && ui.data.baseProfiles[0].id)
        || '';
      var profBefore = getProfile(pid);
      var baselineSig = buildProfileScenesSig(profBefore);
      if (m && profBefore && Array.isArray(profBefore.sceneImages)) {
        m.wizBaselineSceneIds = profBefore.sceneImages.map(function (s) { return s && s.id; }).filter(Boolean);
      }
      var httpOrigin = (typeof window !== 'undefined' && window.location && /^https?:\/\//i.test(window.location.origin)) ? window.location.origin : '';
      var enrichedPrompt = httpOrigin
        ? fallbackInfo.agentPrompt.replace(/POST \/ecom-autopilot\//g, 'POST ' + httpOrigin + '/ecom-autopilot/')
        : fallbackInfo.agentPrompt;
      var syncAfterAgent = function () {
        loadState().then(function () {
          if (ui.taskModal) syncWizardStateFromStore(ui.taskModal, false);
        });
      };
      var stageTitle = fallbackInfo.stage === 'copy' ? 'Agent 兜底 · 创作文案' : 'Agent 兜底 · 策划爆款选题';
      showToast('默认大模型暂不可用，已转交 DeepSeek Harness Agent 兜底…');
      dshBridge.launchTaskSession({
        task: { taskId: 'wiz_fb_' + Date.now().toString(36), status: 'running', command: 'generate_image' },
        isWizardFallback: true,
        wizardWatch: { profileId: pid, baselineSig: baselineSig },
        command: 'generate_image',
        heading: stageTitle,
        badge: fallbackInfo.reason || '默认模型转 Agent 兜底',
        agentPrompt: enrichedPrompt,
        onStateChange: syncAfterAgent,
        onClose: syncAfterAgent,
        onNavigateTab: function (targetTab) { ui.page = 'tabs'; ui.tab = targetTab; loadState(); },
        onOpenProfile: function (pId) { openProductDetail(pId, 'assets'); },
      }).catch(function (err) {
        showToast('转交 Agent 失败：' + (err && err.message ? err.message : String(err)));
      });
    }

    function hydrateWizCopyFromScene(m, sc, carrier) {
      if (!m || !sc) return;
      var vars = Array.isArray(sc.variants) ? sc.variants : [];
      var actV = (m.contextRefs && m.contextRefs.variantId ? vars.find(function (v) { return v.id === m.contextRefs.variantId; }) : null)
        || vars.find(function (v) { return v.id === sc.activeVariantId; })
        || vars[0]
        || null;
      var nextCopy = { title: '', coverLinesText: '', body: '', script: '', hashtagsText: '', visualSuggestion: sc.visualSuggestion || '' };
      if (actV) {
        m.contextRefs = m.contextRefs || {};
        m.contextRefs.variantId = actV.id;
        if (carrier === 'card' && actV.productCard) {
          nextCopy.title = actV.productCard.title || '';
          var sl0 = actV.productCard.fabeSlides && actV.productCard.fabeSlides[0];
          nextCopy.coverLinesText = sl0 && Array.isArray(sl0.lines) ? sl0.lines.join('\n') : '';
          nextCopy.fabeSlides = Array.isArray(actV.productCard.fabeSlides) ? actV.productCard.fabeSlides : [];
          nextCopy.slidePlan = Array.isArray(actV.productCard.slidePlan) ? actV.productCard.slidePlan : [];
          nextCopy.scenePreference = actV.productCard.scenePreference || null;
        } else if (carrier === 'video' && actV.shortVideo) {
          nextCopy.title = actV.shortVideo.title || '';
          nextCopy.coverLinesText = Array.isArray(actV.shortVideo.coverLines) ? actV.shortVideo.coverLines.join('\n') : '';
          nextCopy.script = actV.shortVideo.script || actV.shortVideo.body || '';
          nextCopy.body = actV.shortVideo.body || '';
          nextCopy.hashtagsText = Array.isArray(actV.shortVideo.hashtags) ? actV.shortVideo.hashtags.map(function (h) { return '#' + h; }).join(' ') : '';
          nextCopy.slidePlan = Array.isArray(actV.shortVideo.slidePlan) ? actV.shortVideo.slidePlan : [];
          nextCopy.scenePreference = actV.shortVideo.scenePreference || null;
        } else if (actV.graphicNote) {
          nextCopy.title = actV.graphicNote.title || '';
          nextCopy.coverStyle = actV.graphicNote.coverStyle || sc.coverStyle || '';
          nextCopy.coverLinesText = Array.isArray(actV.graphicNote.coverLines) ? actV.graphicNote.coverLines.join('\n') : '';
          nextCopy.tierRows = Array.isArray(actV.graphicNote.tierRows) ? actV.graphicNote.tierRows : [];
          nextCopy.slideCopies = Array.isArray(actV.graphicNote.slideCopies) ? actV.graphicNote.slideCopies : [];
          nextCopy.body = actV.graphicNote.body || '';
          nextCopy.hashtagsText = Array.isArray(actV.graphicNote.hashtags) ? actV.graphicNote.hashtags.map(function (h) { return '#' + h; }).join(' ') : '';
          nextCopy.slidePlan = Array.isArray(actV.graphicNote.slidePlan) ? actV.graphicNote.slidePlan : [];
          nextCopy.scenePreference = actV.graphicNote.scenePreference || null;
          if (nextCopy.coverStyle) m.contextRefs.coverStyle = nextCopy.coverStyle;
        }
      }
      m.wizCopy = nextCopy;
    }

    function runWizardAiTopics(m) {
      if (!m || m.wizLoadingTopics) return;
      var pChip = (m.chips || []).find(function (c) { return c.type === 'profile' && c.id; });
      var pid = (m.contextRefs && m.contextRefs.profileId) || (pChip && pChip.id) || (ui.data && ui.data.baseProfiles[0] && ui.data.baseProfiles[0].id) || '';
      if (!pid) { showToast('未找到目标商品档案'); return; }
      var ct = (m.contextRefs && m.contextRefs.contentType) || 'note';
      m.wizLoadingTopics = true;
      m.wizFallback = null;
      render();
      api('/profiles/' + encodeURIComponent(pid) + '/ai-topics', {
        method: 'POST',
        body: {
          count: 4,
          direction: m.wizDirection || '',
          benchmarkTitle: m.wizDirection || '',
          funnelFocus: m.wizFunnelFocus || '',
          carrier: ct,
        },
      }).then(function (res) {
        m.wizLoadingTopics = false;
        if (!res || res.needsAgentFallback || !res.ok) {
          m.wizFallback = {
            stage: 'topics',
            reason: (res && res.reason) || '默认大模型调用失败',
            agentPrompt: (res && res.agentPrompt) || '',
          };
          render();
          if (dshBridge && dshBridge.canRunAgent() && m.wizFallback.agentPrompt) {
            launchWizardAgentFallback(m.wizFallback);
          }
          return;
        }
        m.wizTopics = Array.isArray(res.topics) ? res.topics : [];
        m.wizModelTag = res.model || '';
        if (m.wizTopics[0]) {
          m.wizSelectedTopic = m.wizTopics[0];
          m.contextRefs = m.contextRefs || {};
          if (m.wizTopics[0].sceneId) m.contextRefs.sceneId = m.wizTopics[0].sceneId;
          m.contextRefs.variantId = '';
          m.wizCopy = { title: '', coverLinesText: '', body: '', script: '', hashtagsText: '', visualSuggestion: m.wizTopics[0].visualSuggestion || '' };
        }
        showToast('✓ 已用默认大模型策划 ' + m.wizTopics.length + ' 个双轨爆款选题');
        loadState();
      }).catch(function (err) {
        m.wizLoadingTopics = false;
        showToast(err.message);
        render();
      });
    }

    function runWizardAiCopy(m) {
      if (!m || m.wizLoadingCopy) return;
      var pChip = (m.chips || []).find(function (c) { return c.type === 'profile' && c.id; });
      var pid = (m.contextRefs && m.contextRefs.profileId) || (pChip && pChip.id) || (ui.data && ui.data.baseProfiles[0] && ui.data.baseProfiles[0].id) || '';
      var selTopic = m.wizSelectedTopic;
      var topicText = String((selTopic && selTopic.topic) || m.wizCustomTopic || '').trim();
      if (!pid || !topicText) { showToast('请先选定或输入一个选题'); return; }
      var ct = (m.contextRefs && m.contextRefs.contentType) || 'note';
      var noteType = (m.contextRefs && m.contextRefs.noteType === 'organic') ? 'organic' : 'cart';
      var lockedCoverImg = (Array.isArray(m.wizSelectedBaseImages) && m.wizSelectedBaseImages[0]) || '';
      m.wizLoadingCopy = true;
      m.wizFallback = null;
      render();
      api('/profiles/' + encodeURIComponent(pid) + '/ai-copy', {
        method: 'POST',
        body: {
          sceneId: (selTopic && selTopic.sceneId) || (m.contextRefs && m.contextRefs.sceneId) || '',
          topic: topicText,
          funnelTier: (selTopic && selTopic.funnelTier) || '',
          angleTag: (selTopic && selTopic.angleTag) || '',
          painTrigger: (selTopic && selTopic.painTrigger) || '',
          conversionHook: (selTopic && selTopic.conversionHook) || '',
          sellingPoint: (selTopic && selTopic.sellingPoint) || '',
          hookReason: (selTopic && selTopic.hookReason) || '',
          carrier: ct,
          noteType: noteType,
          coverImage: lockedCoverImg,
          userHint: (m.contextRefs && m.contextRefs.viralReplicateHint) || '',
        },
      }).then(function (res) {
        m.wizLoadingCopy = false;
        if (!res || res.needsAgentFallback || !res.ok || !res.copy) {
          m.wizFallback = {
            stage: 'copy',
            reason: (res && res.reason) || '默认大模型调用失败',
            agentPrompt: (res && res.agentPrompt) || '',
          };
          render();
          if (dshBridge && dshBridge.canRunAgent() && m.wizFallback.agentPrompt) {
            launchWizardAgentFallback(m.wizFallback);
          }
          return;
        }
        var cp = res.copy;
        m.wizModelTag = res.model || m.wizModelTag || '';
        m.contextRefs = m.contextRefs || {};
        if (res.sceneId) {
          m.contextRefs.sceneId = res.sceneId;
          if (m.wizSelectedTopic) m.wizSelectedTopic.sceneId = res.sceneId;
        }
        if (res.variantId) m.contextRefs.variantId = res.variantId;
        m.wizCopy = {
          title: cp.title || '',
          coverLinesText: Array.isArray(cp.coverLines) ? cp.coverLines.join('\n') : '',
          fabeSlides: Array.isArray(cp.fabeSlides) ? cp.fabeSlides : [],
          body: cp.body || '',
          script: cp.script || '',
          hashtagsText: Array.isArray(cp.hashtags) ? cp.hashtags.map(function (h) { return '#' + h; }).join(' ') : '',
          slidePlan: Array.isArray(cp.slidePlan) ? cp.slidePlan : [],
          scenePreference: cp.scenePreference || null,
          visualSuggestion: cp.visualSuggestion || (selTopic && selTopic.visualSuggestion) || '',
        };
        showToast('✓ 已按当前封面重写' + (ct === 'card' ? '商品卡' : ct === 'video' ? '视频' : '图文') + '文案');
        loadState().then(function () {
          if (ui.taskModal === m && !m.task) {
            runWizardAutoMatch(m, { forceScene: !m.sceneUserPicked, preferredCoverImage: lockedCoverImg });
          }
        });
      }).catch(function (err) {
        m.wizLoadingCopy = false;
        showToast(err.message);
        render();
      });
    }

    function syncWizardToRefs(m) {
      if (!m || m.command !== 'generate_image') return;
      m.contextRefs = m.contextRefs || {};
      var cp = m.wizCopy || {};
      if (String(cp.title || '').trim()) m.contextRefs.customTitle = String(cp.title).trim();
      if (String(cp.body || '').trim()) m.contextRefs.customBody = String(cp.body).trim();
      else if (String(cp.script || '').trim()) m.contextRefs.customBody = String(cp.script).trim();
      var parsedCover = String(cp.coverLinesText || '').split('\n').map(function (s) { return s.trim(); }).filter(Boolean).slice(0, 2);
      if (parsedCover.length > 0 || m.wizStep >= 2 || String(cp.title || '').trim()) {
        m.contextRefs.customCoverLines = parsedCover;
      }
      if (cp.coverStyle) {
        m.contextRefs.coverStyle = parsedCover.length === 0 && cp.coverStyle === 'clean' ? 'clean' : (cp.coverStyle === 'clean' && parsedCover.length > 0 ? 'douyin_punch' : cp.coverStyle);
      }
      if (Array.isArray(cp.tierRows) && cp.tierRows.length > 0) {
        m.contextRefs.tierRows = cp.tierRows.slice();
      }
      if (Array.isArray(cp.slideCopies) && cp.slideCopies.some(function (s, idx) { return (idx > 0 || (m.contextRefs && m.contextRefs.isReplicateModal)) && String(s || '').trim(); })) {
        m.contextRefs.customSlideCopies = cp.slideCopies.slice();
      }
      if (m.contextRefs && m.contextRefs.isReplicateModal && Array.isArray(m.wizReplicateSlides) && m.wizReplicateSlides.length > 0) {
        m.contextRefs.replicateSlides = m.wizReplicateSlides.slice();
        m.contextRefs.replicateOutputMode = m.contextRefs.replicateOutputMode === 'image' ? 'image' : 'live';
        m.contextRefs.enableLivePhoto = m.contextRefs.replicateOutputMode === 'live';
        m.contextRefs.livePhotoMode = m.contextRefs.replicateOutputMode === 'live' ? 'ai' : 'free';
      }
      if (Array.isArray(m.wizSlideSpecs) && m.wizSlideSpecs.some(function (s) { return String(s || '').trim(); })) {
        m.contextRefs.customSlideSpecs = m.wizSlideSpecs.slice();
      }
      var parsedTags = String(cp.hashtagsText || '').split(/[\s,，、#]+/).map(function (s) { return s.trim(); }).filter(Boolean).slice(0, 12);
      if (parsedTags.length > 0) m.contextRefs.customHashtags = parsedTags;
      if (Array.isArray(m.wizSelectedBaseImages) && m.wizSelectedBaseImages.length > 0) {
        m.contextRefs.selectedBaseImages = m.wizSelectedBaseImages.slice();
      }
      if (m.wizSelectedTopic) {
        if (m.wizSelectedTopic.topic) m.contextRefs.topic = m.wizSelectedTopic.topic;
        if (m.wizSelectedTopic.funnelTier) m.contextRefs.funnelTier = m.wizSelectedTopic.funnelTier;
        if (m.wizSelectedTopic.angleTag) m.contextRefs.angleTag = m.wizSelectedTopic.angleTag;
      }
      if (m.wizMatchResult) {
        if (m.wizMatchResult.coverRole) m.contextRefs.coverRole = m.wizMatchResult.coverRole;
        var slotsArr = Array.isArray(m.wizMatchResult.slots) ? m.wizMatchResult.slots : [];
        if (m.contextRefs.contentType === 'note' && slotsArr.some(function (s, idx) { return idx > 0 && s && s.overlayCopy; })) {
          m.contextRefs.customSlideCopies = slotsArr.map(function (s) { return String((s && s.overlayCopy) || '').trim(); });
        }
      }
    }

    function runWizardAutoMatch(m, opts) {
      if (!m || m.command !== 'generate_image' || m.task) return;
      opts = opts || {};
      var pChip = (m.chips || []).find(function (c) { return c.type === 'profile' && c.id; });
      var pid = (m.contextRefs && m.contextRefs.profileId) || (pChip && pChip.id) || (ui.data && ui.data.baseProfiles[0] && ui.data.baseProfiles[0].id) || '';
      if (!pid) return;
      var ct = (m.contextRefs && m.contextRefs.contentType) || 'note';
      var cp = m.wizCopy || {};
      var tp = m.wizSelectedTopic || {};
      api('/profiles/' + encodeURIComponent(pid) + '/match-media', {
        method: 'POST',
        body: {
          sceneId: tp.sceneId || (m.contextRefs && m.contextRefs.sceneId) || '',
          variantId: (m.contextRefs && m.contextRefs.variantId) || '',
          sourceImageSetId: (m.contextRefs && m.contextRefs.sourceImageSetId) || '',
          carrier: ct,
          topic: tp.topic || m.wizCustomTopic || '',
          title: cp.title || '',
          body: cp.body || cp.script || '',
          painTrigger: tp.painTrigger || '',
          sellingPoint: tp.sellingPoint || '',
          funnelTier: tp.funnelTier || '',
          slidePlan: Array.isArray(cp.slidePlan) ? cp.slidePlan : [],
          scenePreference: cp.scenePreference || null,
          preferredCoverImage: opts.preferredCoverImage || '',
          forceRematch: Boolean(opts.forceRematch),
        },
      }).then(function (matched) {
        if (!ui.taskModal || ui.taskModal !== m || m.task || !matched) return;
        m.wizMatchResult = matched;
        m.contextRefs = m.contextRefs || {};
        if (Array.isArray(matched.selectedBaseImages) && matched.selectedBaseImages.length > 0) {
          m.wizSelectedBaseImages = matched.selectedBaseImages.slice();
          m.contextRefs.selectedBaseImages = matched.selectedBaseImages.slice();
        }
        if (matched.coverRole) m.contextRefs.coverRole = matched.coverRole;
        if (opts.forceScene && matched.recommendedScene && matched.recommendedScene.id) {
          m.contextRefs.sceneImageId = matched.recommendedScene.id;
        }
        render();
        refreshModalPromptPreview();
      }).catch(function () {
        refreshModalPromptPreview();
      });
    }

    function refreshModalPromptPreview() {
      var m = ui.taskModal;
      if (!m || m.command !== 'generate_image' || m.task) return;
      var seq = ++ui.promptPreviewSeq;
      var profileChip = (m.chips || []).find(function (c) { return c.type === 'profile' && c.id; });
      var negChip = (m.chips || []).find(function (c) { return c.type === 'negative'; });
      var refs = Object.assign({}, m.contextRefs || {}, { avoidZeroExposure: Boolean(negChip) });
      var pid = (profileChip && profileChip.id) || refs.profileId || '';
      api('/prompts/preview', {
        method: 'POST',
        body: { profileId: pid, contextRefs: refs },
      }).then(function (pv) {
        if (!ui.taskModal || ui.taskModal !== m || seq !== ui.promptPreviewSeq || m.task) return;
        if (!pv || typeof pv !== 'object') return;
        m.promptHint = pv.hint || '';
        if (!pv.skipPrompt && pv.prompt) {
          m.prompt = pv.prompt;
          m.previewLoadedPrompt = pv.prompt;
          m.promptEditedByUser = false;
        } else if (pv.skipPrompt) {
          if (!m.promptEditedByUser) m.prompt = '';
          m.previewLoadedPrompt = '';
        }
        var activeEl = typeof document !== 'undefined' ? document.activeElement : null;
        var isEditingWizardInput = Boolean(activeEl && activeEl.id && (activeEl.id === 'eaModalTitleInput' || activeEl.id.indexOf('eaWiz') === 0));
        if (!isEditingWizardInput) {
          render();
          var ta = container.querySelector('#eaTaskPromptInput');
          if (ta) autoResizeComposer(ta);
        }
      }).catch(function () {});
    }

    function getUiCfg(d) {
      var raw = (d && d.uiConfig) || (ui.data && ui.data.uiConfig) || {};
      var legacyDefaultTitle = '商品卡自运营工作台 · iPhone 18 Pro Max 透明壳';
      var defNav = [
        { key: 'overview', label: '总览' },
        { key: 'launch', label: '图文' },
        { key: 'assets', label: '资产' },
      ];
      var defSub = {
        assets: [
          { key: 'media', label: '素材' },
          { key: 'cases', label: '案例' },
          { key: 'products', label: '产品' },
        ],
        launch: [
          { key: 'all', label: '全部' },
          { key: 'live', label: '实况' },
          { key: 'note', label: '图文' },
        ],
        race: [
          { key: 'all', label: '全部' },
          { key: 'winners', label: '赢家' },
          { key: 'redlines', label: '红线' },
        ],
      };
      var rawSub = (raw.subNavs && typeof raw.subNavs === 'object') ? raw.subNavs : {};
      var rawBrand = String(raw.brandTitle || '').trim();
      var effBrand = (!rawBrand || rawBrand === legacyDefaultTitle) ? '实况图文RSI' : rawBrand;
      var normSub = function (arr, defList) {
        if (!Array.isArray(arr) || arr.length === 0) return defList.map(function (x) { return { key: x.key, label: x.label }; });
        var allow = {};
        defList.forEach(function (x) { allow[x.key] = x.label; });
        var seen = {};
        var out = [];
        arr.forEach(function (x) {
          if (!x || !allow[x.key] || seen[x.key]) return;
          seen[x.key] = true;
          out.push({ key: x.key, label: x.label || allow[x.key] });
        });
        defList.forEach(function (x) {
          if (!seen[x.key]) out.push({ key: x.key, label: x.label });
        });
        return out;
      };
      return {
        brandTitle: effBrand,
        navTabs: normSub(raw.navTabs, defNav),
        subNavs: {
          assets: normSub(rawSub.assets, defSub.assets),
          launch: normSub(rawSub.launch, defSub.launch),
          race: normSub(rawSub.race, defSub.race),
        },
      };
    }

    function ensureCfgDraft() {
      if (ui.cfgDraft && ui.cfgDraft.modelConfig) return ui.cfgDraft;
      var d = ui.data || {};
      var q = d.quota || {};
      var mc = d.modelConfig || {};
      var uc = getUiCfg(d);
      ui.cfgDraft = {
        tab: 'model',
        modelTab: 'copy',
        promptTab: 'liveNoteCopy',
        quota: {
          dailyCardLimit: Number(q.dailyCardLimit || 3),
          cleanDays: Number(q.cleanDays || 7),
          dailyPublishLimit: Number(q.dailyPublishLimit || 20),
          dailyDelistLimit: Number(q.dailyDelistLimit || 20),
        },
        modelConfig: {
          copyModelKey: mc.copyModelKey || '',
          copyThinkingLevel: mc.copyThinkingLevel || 'auto',
          tagModelKey: mc.tagModelKey || '',
          tagThinkingLevel: mc.tagThinkingLevel || 'auto',
          imageModel: mc.imageModel || '',
          imageResolution: mc.imageResolution || '1.5k',
          imageAspectRatio: mc.imageAspectRatio || '3:4',
          imageUnlimited: mc.imageUnlimited !== false,
          imageUnlimitedGuard: mc.imageUnlimitedGuard || null,
          videoModel: mc.videoModel || 'dreamina_seedance_40_vision',
          videoResolution: mc.videoResolution || '720p',
        },
        copyPrompts: Object.assign({}, (d.copyPrompts && typeof d.copyPrompts === 'object') ? d.copyPrompts : {}),
        uiConfig: uc,
      };
      return ui.cfgDraft;
    }

    function openConfigPage(subTab) {
      ui.page = 'tabs';
      ui.tab = 'assets';
      ui.quotaOpen = false;
      if (subTab) {
        ui.assetsSubTab = (subTab === 'model' || subTab === 'platform') ? 'system' : subTab;
      } else if (!['products', 'cases', 'media', 'system'].includes(ui.assetsSubTab)) {
        ui.assetsSubTab = (ui.assetsSubTab === 'model' || ui.assetsSubTab === 'platform') ? 'system' : 'products';
      }
      ensureCfgDraft();
      ensureLlmMeta();
      loadJimengMeta(false);
      ensurePlatformRows();
      render();
    }

    // 平台装卸：/platforms 返回「已安装」全量（含停用），配置里才能把停用平台装回来。
    function ensurePlatformRows() {
      api('/platforms').then(function (rows) {
        ui.platformRows = Array.isArray(rows) ? rows : [];
        render();
      }).catch(function () {
        ui.platformRows = Array.isArray(ui.platformRows) ? ui.platformRows : [];
      });
    }

    function ensureLlmMeta() {
      if (ui.llmMeta || ui.llmMetaLoading) return;
      ui.llmMetaLoading = true;
      api('/llm/models').then(function (data) {
        ui.llmMeta = data || { defaultKey: '', models: [{ key: '', label: '当前默认模型' }], thinkingLevels: [] };
        ui.llmMetaLoading = false;
        render();
      }).catch(function () {
        ui.llmMetaLoading = false;
      });
    }

    function runAiPolishCopy(scope, field) {
      var safeScope = scope === 'note' ? 'note' : (scope === 'product' ? 'product' : 'wizard');
      if (ui.aiPolishLoading) return;
      var globalMc = (ui.data && ui.data.modelConfig) || {};
      var modelKey = globalMc.copyModelKey || '';
      var thinkingLevel = globalMc.copyThinkingLevel || 'auto';

      if (safeScope === 'product') {
        var pd = ui.peDraft;
        if (!pd) return;
        var prodField = field === 'tags' ? 'tags' : 'title';
        var prodLoadKey = 'product:' + prodField;
        ui.aiPolishLoading = prodLoadKey;
        render();
        api('/profiles/polish-copy', {
          method: 'POST',
          body: {
            field: prodField,
            title: String(pd.title || ''),
            tags: Array.isArray(pd.sellingPoints) ? pd.sellingPoints : [],
            profileId: pd.id || '',
            profileOverride: {
              category: pd.category || '',
              specs: Array.isArray(pd.specs) ? pd.specs : [],
              styles: Array.isArray(pd.styles) ? pd.styles : [],
              attributes: Array.isArray(pd.attributes) ? pd.attributes : [],
            },
            modelKey: modelKey,
            thinkingLevel: thinkingLevel,
          },
        }).then(function (res) {
          ui.aiPolishLoading = '';
          if (!res || !ui.peDraft) { render(); return; }
          if (prodField === 'title' && res.title) ui.peDraft.title = res.title;
          if (prodField === 'tags' && Array.isArray(res.tags) && res.tags.length > 0) ui.peDraft.sellingPoints = res.tags;
          ui.aiPolishFlash = prodLoadKey;
          showToast(prodField === 'title' ? '已重新生成商品标题' : ('已重新生成 ' + (ui.peDraft.sellingPoints || []).length + ' 个分层标签'));
          render();
          setTimeout(function () {
            if (ui.aiPolishFlash === prodLoadKey) {
              ui.aiPolishFlash = '';
              render();
            }
          }, 1200);
        }).catch(function (err) {
          ui.aiPolishLoading = '';
          showToast('AI 生成失败：' + (err && err.message ? err.message : String(err)), true);
          render();
        });
        return;
      }

      var safeField = (field === 'title' || field === 'body' || field === 'hashtags') ? field : 'all';
      var loadKey = safeScope + ':' + safeField;

      var title = '';
      var body = '';
      var hashtags = [];
      var noteType = 'cart';
      var profileId = '';

      if (safeScope === 'note') {
        var nd = ui.neDraft;
        if (!nd) return;
        title = String(nd.title || '');
        body = String(nd.body || '');
        hashtags = Array.isArray(nd.hashtags) ? nd.hashtags : [];
        noteType = nd.noteType === 'organic' ? 'organic' : 'cart';
        profileId = nd.baseProfileId || '';
      } else {
        var m = ui.taskModal;
        if (!m || m.task) return;
        var cp = m.wizCopy || {};
        title = String(cp.title || '');
        body = String(cp.body || '');
        hashtags = String(cp.hashtagsText || '').split(/[\s,，、#]+/).map(function (s) { return s.trim(); }).filter(Boolean);
        noteType = (m.contextRefs && m.contextRefs.noteType === 'organic') ? 'organic' : 'cart';
        profileId = (m.contextRefs && m.contextRefs.profileId) || '';
        modelKey = (m.contextRefs && m.contextRefs.copyModelKey) || globalMc.copyModelKey || '';
        thinkingLevel = (m.contextRefs && m.contextRefs.copyThinkingLevel) || globalMc.copyThinkingLevel || 'auto';
      }

      ui.aiPolishLoading = loadKey;
      render();
      api('/notes/polish-copy', {
        method: 'POST',
        body: {
          field: safeField,
          title: title,
          body: body,
          hashtags: hashtags,
          noteType: noteType,
          profileId: profileId,
          modelKey: modelKey,
          thinkingLevel: thinkingLevel,
        },
      }).then(function (res) {
        ui.aiPolishLoading = '';
        if (!res) { render(); return; }
        if (safeScope === 'note' && ui.neDraft) {
          if ((safeField === 'title' || safeField === 'all') && res.title !== undefined) ui.neDraft.title = res.title;
          if ((safeField === 'body' || safeField === 'all') && res.body !== undefined) ui.neDraft.body = res.body;
          if ((safeField === 'hashtags' || safeField === 'all') && Array.isArray(res.hashtags)) ui.neDraft.hashtags = res.hashtags;
        } else if (safeScope === 'wizard' && ui.taskModal) {
          ui.taskModal.wizCopy = ui.taskModal.wizCopy || {};
          if ((safeField === 'title' || safeField === 'all') && res.title !== undefined) ui.taskModal.wizCopy.title = res.title;
          if ((safeField === 'body' || safeField === 'all') && res.body !== undefined) ui.taskModal.wizCopy.body = res.body;
          if ((safeField === 'hashtags' || safeField === 'all') && Array.isArray(res.hashtags)) {
            ui.taskModal.wizCopy.hashtagsText = res.hashtags.map(function (h) { return '#' + String(h || '').replace(/^#/, ''); }).join(' ');
          }
        }
        ui.aiPolishFlash = loadKey;
        var fldLbl = safeField === 'title' ? '标题' : (safeField === 'body' ? '正文' : (safeField === 'hashtags' ? '话题标签' : '全套文案'));
        showToast('已润色' + fldLbl + '（' + (res.styleLabel || (noteType === 'organic' ? 'KOC 好物分享' : 'KOL 好物推荐')) + '）');
        render();
        setTimeout(function () {
          if (ui.aiPolishFlash === loadKey) {
            ui.aiPolishFlash = '';
            render();
          }
        }, 1200);
      }).catch(function (err) {
        ui.aiPolishLoading = '';
        showToast('AI 润色失败：' + (err && err.message ? err.message : String(err)), true);
        render();
      });
    }

    function dispatchModalTask() {
      var m = ui.taskModal;
      if (!m || m.launching) return;
      // 失败任务原地重试：走 /tasks/:id/resume 复用原任务与断点，绝不新建一堆重复生图任务
      if (m.task && m.task.taskId && m.task.status === 'failed') {
        m.error = '';
        m.launching = true;
        render();
        api('/tasks/' + encodeURIComponent(m.task.taskId) + '/resume', {
          method: 'POST',
          body: { runScript: true },
        }).then(function (resumedTask) {
          m.task = resumedTask || m.task;
          m.launching = false;
          loadState();
          render();
          pollActiveTask(m.task.taskId);
        }).catch(function (err) {
          m.launching = false;
          m.error = err.message;
          showToast('重试失败：' + err.message);
          render();
        });
        return;
      }
      if (m.contextRefs && m.contextRefs.isReplicateModal && m.contextRefs.replicateOutputMode === 'copy') {
        runAiPolishCopy('wizard', 'all');
        return;
      }
      syncWizardToRefs(m);
      // Silent background sync of inline-edited copy back to 产品库→选题 (0 extra save clicks)
      if (m.command === 'generate_image' && !(m.contextRefs && m.contextRefs.mode) && m.wizSelectedTopic && m.wizSelectedTopic.topic && m.wizCopy && String(m.wizCopy.title || '').trim()) {
        var spChip = (m.chips || []).find(function (c) { return c.type === 'profile' && c.id; });
        var spPid = (m.contextRefs && m.contextRefs.profileId) || (spChip && spChip.id) || '';
        if (spPid) {
          var spCp = m.wizCopy;
          api('/profiles/' + encodeURIComponent(spPid) + '/topics/save', {
            method: 'POST',
            body: {
              sceneId: m.wizSelectedTopic.sceneId || (m.contextRefs && m.contextRefs.sceneId) || '',
              variantId: (m.contextRefs && m.contextRefs.variantId) || '',
              topic: m.wizSelectedTopic.topic,
              funnelTier: m.wizSelectedTopic.funnelTier || '',
              angleTag: m.wizSelectedTopic.angleTag || '',
              painTrigger: m.wizSelectedTopic.painTrigger || '',
              conversionHook: m.wizSelectedTopic.conversionHook || '',
              sellingPoint: m.wizSelectedTopic.sellingPoint || '',
              kocAngle: m.wizSelectedTopic.hookReason || '',
              visualSuggestion: spCp.visualSuggestion || m.wizSelectedTopic.visualSuggestion || '',
              carrier: (m.contextRefs && m.contextRefs.contentType) || 'note',
              title: spCp.title || '',
              coverLines: String(spCp.coverLinesText || '').split('\n').map(function (s) { return s.trim(); }).filter(Boolean).slice(0, 2),
              body: spCp.body || '',
              script: spCp.script || '',
              hashtags: String(spCp.hashtagsText || '').split(/[\s,，、#]+/).map(function (s) { return s.trim(); }).filter(Boolean).slice(0, 12),
              slidePlan: Array.isArray(spCp.slidePlan) ? spCp.slidePlan : [],
              scenePreference: spCp.scenePreference || null,
            },
          }).catch(function () {});
        }
      }
      var refs = Object.assign({}, m.contextRefs);
      var profileChip = m.chips.find(function (c) { return c.type === 'profile' && c.id; });
      var viralChip = m.chips.find(function (c) { return c.type === 'viral' && c.id; });
      var negChip = m.chips.find(function (c) { return c.type === 'negative'; });
      if (profileChip && !refs.profileId) refs.profileId = profileChip.id;
      if (viralChip && !refs.viralRefId) refs.viralRefId = viralChip.id;
      if (refs.mode === 'sync_products') {
        var limVal = Math.round(Number(refs.maxImportPerRun || 1));
        refs.maxImportPerRun = Number.isFinite(limVal) && limVal >= 1 && limVal <= 10 ? limVal : 1;
      }
      refs.avoidZeroExposure = Boolean(negChip);
      // 平台默认值：按 capabilities 选第一个声明该能力的已装平台，避免后端落到未安装平台的默认值。
      if (m.command === 'publish_product' && refs.mode !== 'relist' && !refs.publishPlatform) {
        var pubBatchD = describeQueueBatch(queueItemsForState(ui.data, refs));
        var pubCapsD = pubBatchD.primary === 'mixed'
          ? ['card.publish', 'note.publish', 'video.publish']
          : [pubBatchD.primary === 'note' ? 'note.publish' : (pubBatchD.primary === 'video' ? 'video.publish' : 'card.publish')];
        var pubIdsD = platformIdsForCaps(ui.data, pubCapsD);
        if (pubIdsD.length > 0) refs.publishPlatform = pubIdsD[0];
      }
      if (refs.mode === 'sync_products' && !refs.syncPlatform) {
        var syncIdsD = platformIdsForCaps(ui.data, ['products.sync']);
        if (syncIdsD.length > 0) refs.syncPlatform = syncIdsD[0];
      }
      var sendPrompt = m.prompt;
      if (m.command === 'generate_image') {
        if (m.promptEditedByUser && String(m.prompt || '').trim()) {
          refs.customFinalPrompt = true;
        } else if (m.previewLoadedPrompt && m.prompt === m.previewLoadedPrompt) {
          sendPrompt = '';
        }
      }

      m.error = '';
      m.launching = true;
      m.showAdvanced = false;
      m.showLogs = false;
      m.logsToggled = false;
      render();

      api('/tasks', {
        method: 'POST',
        body: { command: m.command, prompt: sendPrompt, contextRefs: refs },
      }).then(function (task) {
        m.task = task;
        m.fallbackTriggered = false;
        // Script-First: immediately execute deterministic local runner (0 Agent loops)!
        return api('/tasks/' + encodeURIComponent(task.taskId) + '/run', { method: 'POST' })
          .then(function (runningTask) {
            m.task = runningTask || task;
            m.launching = false;
            loadState();
            render();
            pollActiveTask(task.taskId);
          });
      }).catch(function (err) {
        m.launching = false;
        m.error = err.message;
        showToast('本地拦截：' + err.message);
        render();
      });
    }

    function fetchBotContext() {
      var activeView = ui.page === 'tabs' ? ui.tab : ui.page;
      var activeEntityId = ui.page === 'product_detail' ? ui.activeProfileId : ui.page === 'viral_detail' ? ui.activeViralId : '';
      api('/bot-context', {
        method: 'POST',
        body: { query: ui.botQuery, activeView: activeView, activeEntityId: activeEntityId },
      }).then(function (res) {
        ui.botChips = (res && res.chips) || [];
        var activeEl = document.activeElement;
        var restoreBotFocus = activeEl && activeEl.id === 'eaBotInput';
        var selStart = restoreBotFocus ? activeEl.selectionStart : null;
        render();
        if (restoreBotFocus) {
          var nextInp = container.querySelector('#eaBotInput');
          if (nextInp) {
            autoResizeComposer(nextInp);
            nextInp.focus();
            if (selStart !== null) nextInp.setSelectionRange(selStart, selStart);
          }
        }
      }).catch(function () {});
    }

    function openBotModal() {
      ui.botOpen = true;
      ui.botDismissed = {};
      fetchBotContext();
      render();
      setTimeout(function () {
        var inp = container.querySelector('#eaBotInput');
        if (inp) {
          autoResizeComposer(inp);
          inp.focus();
        }
      }, 30);
    }

    function executeBotCommand() {
      var q = String(ui.botQuery || '').trim();
      if (!q) { showToast('请输入指令或点选快捷指令'); return; }
      var visibleChips = ui.botChips.filter(function (c) { return !ui.botDismissed[c.key]; });
      ui.botOpen = false;
      if (/获取|同步/.test(q) && /数据|赛马|曝光/.test(q)) {
        openTaskModal({ command: 'fetch_metrics', heading: '同步曝光/出单', badge: 'Ego (Lite) 数据同步', prompt: q, chips: visibleChips });
        return;
      }
      if (/清理|下架/.test(q) && /零曝光|商品/.test(q)) {
        openTaskModal({ command: 'delist_product', heading: '清理零曝光', badge: '防误删硬锁校验', prompt: q, chips: visibleChips });
        return;
      }
      if (/发车|上架|发布/.test(q) && !/生成|裂变|复刻/.test(q)) {
        ui.page = 'tabs';
        ui.tab = 'launch';
        openTaskModal({ command: 'publish_product', heading: '发布商品', badge: '批量发车', prompt: q, chips: visibleChips });
        return;
      }
      var pChip = visibleChips.find(function (c) { return c.type === 'profile' && c.id; });
      var isVideoIntent = /视频|短视频|拍/.test(q);
      var isNoteIntent = !isVideoIntent && /图文|种草|挂车/.test(q);
      openTaskModal({
        command: 'generate_image',
        heading: isVideoIntent ? '生成带货视频' : (isNoteIntent ? '生成带货图文' : '生成商品卡'),
        badge: pChip ? pChip.label : (isVideoIntent ? '带货视频生成' : (isNoteIntent ? '带货图文生成' : '商品卡生成')),
        profileId: pChip ? pChip.id : undefined,
        prompt: q,
        chips: visibleChips,
        contextRefs: isVideoIntent
          ? { contentType: 'video', paradigm: '开箱上手', videoMode: 'ai_seedance', durationSec: 5, aspectRatio: '9:16' }
          : (isNoteIntent
            ? { contentType: 'note', paradigm: '开箱实测', imageMode: 'ai_ugc', aspectRatio: '3:4' }
            : { contentType: 'card' }),
      });
    }

    function uploadImageFile(file, onDone) {
      if (!file) return;
      if (!file.type || !file.type.startsWith('image/')) {
        showToast('纯商品卡模式仅支持图片格式，已拦截非图片文件');
        return;
      }
      var reader = new FileReader();
      reader.onload = function () {
        api('/upload-image', {
          method: 'POST',
          body: { filename: file.name, dataUrl: reader.result },
        }).then(function (res) {
          onDone(res.filename);
        }).catch(function (err) {
          showToast('上传失败：' + err.message);
        });
      };
      reader.readAsDataURL(file);
    }

    function uploadImageFiles(fileList, onEachDone, onAllDone) {
      var files = Array.prototype.slice.call(fileList || []).filter(Boolean);
      if (!files.length) return;
      var uploadedCount = 0;
      function next(idx) {
        if (idx >= files.length) {
          if (onAllDone) onAllDone(uploadedCount);
          return;
        }
        var f = files[idx];
        if (!f.type || !f.type.startsWith('image/')) {
          showToast('已跳过非图片文件：' + (f.name || ''));
          next(idx + 1);
          return;
        }
        var reader = new FileReader();
        reader.onload = function () {
          api('/upload-image', {
            method: 'POST',
            body: { filename: f.name, dataUrl: reader.result },
          }).then(function (res) {
            uploadedCount += 1;
            if (onEachDone) onEachDone(res.filename);
          }).catch(function (err) {
            showToast('上传失败：' + err.message);
          }).finally(function () {
            next(idx + 1);
          });
        };
        reader.onerror = function () { next(idx + 1); };
        reader.readAsDataURL(f);
      }
      next(0);
    }

    function uploadVideoFile(file, onDone) {
      if (!file) return;
      var extOk = /\.(mp4|mov|webm|m4v)$/i.test(file.name || '');
      if ((!file.type || !file.type.startsWith('video/')) && !extOk) {
        showToast('主图视频仅支持 MP4 / MOV / WEBM 格式');
        return;
      }
      if (file.size > 100 * 1024 * 1024) {
        showToast('主图视频不能超过 100MB');
        return;
      }
      showToast('正在上传主图视频…');
      fetch(apiBase + '/upload-video?filename=' + encodeURIComponent(file.name || 'main_video.mp4'), {
        method: 'POST',
        headers: { 'content-type': file.type || 'video/mp4' },
        body: file,
        cache: 'no-store',
      }).then(function (res) {
        return res.text().then(function (txt) {
          var json = {};
          try { json = txt ? JSON.parse(txt) : {}; } catch (_) { json = { ok: false, error: txt.slice(0, 160) }; }
          if (!res.ok || json.ok === false) throw new Error(json.error || ('HTTP ' + res.status));
          return json.data || json;
        });
      }).then(function (data) {
        onDone(data.filename);
      }).catch(function (err) {
        showToast('主图视频上传失败：' + (err && err.message ? err.message : String(err)));
      });
    }

    // ── Renderers ────────────────────────────────────────────────────────────
    function paginateWall(items, key) {
      var pageSize = [8, 16, 32, 128].indexOf(Number(ui.wallPageSize)) >= 0 ? Number(ui.wallPageSize) : 8;
      var total = items.length;
      var totalPages = Math.max(1, Math.ceil(total / pageSize));
      ui.wallPages = ui.wallPages || { launch: 1, media: 1, products: 1, cases: 1 };
      var curPage = Math.min(Math.max(1, Number(ui.wallPages[key] || 1)), totalPages);
      ui.wallPages[key] = curPage;
      var start = (curPage - 1) * pageSize;
      var pageItems = items.slice(start, start + pageSize);
      var pagerHtml = '';
      if (total > 0) {
        var nums = [];
        for (var pi = 1; pi <= totalPages; pi += 1) {
          if (totalPages <= 7 || pi === 1 || pi === totalPages || Math.abs(pi - curPage) <= 1) {
            nums.push(pi);
          } else if (nums[nums.length - 1] !== '...') {
            nums.push('...');
          }
        }
        pagerHtml = '<div style="display:flex;align-items:center;justify-content:center;gap:6px;padding:6px 0 2px;flex-wrap:wrap">'
          + (totalPages > 1
            ? '<button type="button" class="ea-btn xs" data-wall-page="' + esc(key + ':' + Math.max(1, curPage - 1)) + '" ' + (curPage <= 1 ? 'disabled' : '') + '>上一页</button>'
              + nums.map(function (n) {
                if (n === '...') return '<span style="font-size:12px;color:#a1a1aa;padding:0 4px">…</span>';
                return '<button type="button" class="ea-btn xs ' + (n === curPage ? 'primary' : '') + ' ea-mono" data-wall-page="' + esc(key + ':' + n) + '">' + n + '</button>';
              }).join('')
              + '<button type="button" class="ea-btn xs" data-wall-page="' + esc(key + ':' + Math.min(totalPages, curPage + 1)) + '" ' + (curPage >= totalPages ? 'disabled' : '') + '>下一页</button>'
            : '')
          + '<select class="ea-select" data-wall-page-size="' + esc(key) + '" style="height:26px;padding:0 22px 0 8px;font-size:11px;width:auto;min-width:78px">'
          + [8, 16, 32, 128].map(function (sz) {
            return '<option value="' + sz + '" ' + (pageSize === sz ? 'selected' : '') + '>' + sz + ' / 页</option>';
          }).join('')
          + '</select>'
          + '<span style="font-size:11px;color:#71717a;margin-left:4px">共 ' + total + ' 项</span>'
          + '</div>';
      }
      return { pageItems: pageItems, pagerHtml: pagerHtml, curPage: curPage, totalPages: totalPages, start: start };
    }

    function buildCaseLivePool(d) {
      var groups = [];
      var flat = [];
      (Array.isArray(d && d.viralRefs) ? d.viralRefs : []).forEach(function (vr) {
        if (!vr || !Array.isArray(vr.liveMedia)) return;
        var liveSlides = [];
        vr.liveMedia.forEach(function (lm, idx) {
          if (!lm || !lm.video) return; // 严格排除案例中的静态图
          liveSlides.push({ lm: lm, idx: idx });
        });
        if (!liveSlides.length) return;
        var grpItems = liveSlides.map(function (entry, orderIdx) {
          var lm = entry.lm;
          var img = lm.image || (Array.isArray(vr.images) && vr.images[entry.idx]) || (Array.isArray(vr.images) && vr.images[0]) || '';
          var baseTitle = String(vr.title || '实况案例').trim();
          var itemObj = {
            id: 'c:' + vr.id + ':' + entry.idx,
            caseId: vr.id,
            caseTitle: baseTitle,
            slideIdx: entry.idx,
            liveOrder: orderIdx + 1,
            title: liveSlides.length > 1 ? (baseTitle + ' #' + (orderIdx + 1)) : baseTitle,
            image: img,
            video: lm.video,
            pvtZip: lm.pvtZip || '',
            isLive: true,
          };
          flat.push(itemObj);
          return itemObj;
        });
        groups.push({ caseId: vr.id, caseTitle: String(vr.title || '实况案例').trim(), items: grpItems });
      });
      return { groups: groups, flat: flat };
    }

    function buildProductImgGroups(d) {
      var groups = [];
      var flat = [];
      (Array.isArray(d && d.baseProfiles) ? d.baseProfiles : []).forEach(function (bp) {
        if (!bp) return;
        var seen = {};
        var imgs = [];
        var pushImg = function (fn) {
          var s = String(fn || '').trim();
          if (s && !seen[s]) { seen[s] = true; imgs.push(s); }
        };
        if (Array.isArray(bp.imageSets) && bp.imageSets.length > 0) {
          bp.imageSets.forEach(function (st) {
            if (st && Array.isArray(st.mainImages)) st.mainImages.forEach(pushImg);
          });
        }
        if (Array.isArray(bp.mainImages)) bp.mainImages.forEach(pushImg);
        if (!imgs.length) return;
        var pName = String(bp.shortTitle || bp.title || bp.code || '产品').trim();
        var grpItems = imgs.map(function (fn, idx) {
          var obj = { profileId: bp.id, profileName: pName, image: fn, order: idx + 1 };
          flat.push(obj);
          return obj;
        });
        groups.push({ profileId: bp.id, profileName: pName, items: grpItems });
      });
      return { groups: groups, flat: flat };
    }

    function renderOverviewTab(d) {
      var ap = (d && d.autopilot) || { enabled: false, intervalMin: 30, dailyLiveTarget: 6, dailyNoteTarget: 3, currentStatusText: '待机中', feed: [] };
      var mediaAssetsList = Array.isArray(d.mediaAssets) ? d.mediaAssets : [];
      var liveCount = mediaAssetsList.filter(function (m) { return m && m.mediaType === 'live'; }).length;
      var pendingNotes = (d.queue || []).filter(function (q) {
        return q && q.publishStatus !== 'published' && q.publishStatus !== 'pending_claim' && (q.contentType === 'note' || Boolean(q.noteId));
      });
      var noteRaceMetrics = (d.raceMetrics || []).filter(function (r) {
        return r && r.contentType !== 'video' && !r.videoId && (r.contentType === 'note' || Boolean(r.noteId) || Boolean(r.douyinNoteId) || Boolean(r.xhsNoteId));
      });
      var totalExp = noteRaceMetrics.reduce(function (s, r) { return s + Number(r.exposure || 0); }, 0);
      var totalOrders = noteRaceMetrics.reduce(function (s, r) { return s + Number(r.orders || 0); }, 0);
      var gpmBase = d.gpmBaseline || { baselineGpm: 0 };
      var activeTasks = (d.tasks || []).filter(function (tk) {
        return tk && (tk.status === 'pending' || tk.status === 'running' || tk.status === 'waiting_auth');
      });
      var authTasks = activeTasks.filter(function (tk) { return tk.status === 'waiting_auth'; });
      var feedItems = Array.isArray(ap.feed) ? ap.feed.slice(0, 10) : [];
      var actSummary = (d && d.actionSummary) || null;
      var isLinkedRow = function (r) { return r && r.attributionStatus !== 'unlinked' && r.attributionStatus !== 'orphan'; };
      var isDataReadyRow = function (r) { return !r || !r.gpmVerdict || r.gpmVerdict.dataAvailable !== false; };
      var chaseNoteCnt = actSummary && actSummary.chaseCount !== undefined ? Number(actSummary.chaseCount || 0) : noteRaceMetrics.filter(function (r) {
        var gv = (r.gpmVerdict && r.gpmVerdict.verdict) || '';
        var act = (r.gpmVerdict && r.gpmVerdict.action) || '';
        return isLinkedRow(r) && isDataReadyRow(r) && r.status !== '已下架' && !r.winnerArchived && (act === 'chase_variant' || gv === 'win' || gv === 'strong_win' || r.orders > 0);
      }).length;
      var switchNoteCnt = actSummary && actSummary.switchCount !== undefined ? Number(actSummary.switchCount || 0) : noteRaceMetrics.filter(function (r) {
        var gv = (r.gpmVerdict && r.gpmVerdict.verdict) || '';
        var act = (r.gpmVerdict && r.gpmVerdict.action) || '';
        return isLinkedRow(r) && isDataReadyRow(r) && r.status !== '已下架' && !r.winnerArchived && (act === 'switch_combo' || gv === 'lose');
      }).length;
      var cleanNoteCnt = actSummary && actSummary.cleanCount !== undefined ? Number(actSummary.cleanCount || 0) : noteRaceMetrics.filter(function (r) { return isLinkedRow(r) && r.canDelist; }).length;
      var axisShortMap = { hook: '钩子', visual: '画面', structure: '文案' };
      var chaseAxisShort = axisShortMap[actSummary && actSummary.chaseNextAxis] || '钩子';
      var pendingSignalBits = [];
      if (actSummary && Number(actSummary.syncPendingCount) > 0) pendingSignalBits.push('待同步 ' + Number(actSummary.syncPendingCount) + ' 篇');
      if (actSummary && Number(actSummary.unlinkedCount) > 0) pendingSignalBits.push('待关联 ' + Number(actSummary.unlinkedCount) + ' 篇');
      if (actSummary && Number(actSummary.orphanCount) > 0) pendingSignalBits.push('待绑定 ' + Number(actSummary.orphanCount) + ' 篇');
      var chaseSignalTitle = chaseNoteCnt > 0
        ? ('追变体 ' + chaseNoteCnt + '：赢家组合，下一轴 ' + chaseAxisShort)
        : ('追变体 0：' + (pendingSignalBits.length ? pendingSignalBits.join(' · ') : '暂无赢家组合'));
      var switchSignalTitle = switchNoteCnt > 0
        ? ('待改图 ' + switchNoteCnt + '：T+3 观看不足或低转化，换卖点×场景')
        : ('待改图 0：' + (pendingSignalBits.length ? pendingSignalBits.join(' · ') : '暂无待改图'));
      var cleanSignalTitle = '待清理 ' + cleanNoteCnt + '：仅已确认零曝光/零播放且满足清理天数';
      var winnerLiveAssets = mediaAssetsList.filter(function (m) {
        return m && m.rsiStatus === 'winner';
      }).slice(0, 6);

      var expStr = totalExp >= 10000 ? ((totalExp / 10000).toFixed(1) + '万') : totalExp.toLocaleString();

      // Layer 1: 4-stage order funnel + 1-line bottleneck diagnosis（≥2 个平台时按渠道切换，服务端已分渠道统计）
      var funnelMap = (d && d.funnels) || {};
      var funnelChIds = Object.keys(funnelMap);
      var funnelCh = (funnelChIds.length > 1 && funnelMap[ui.funnelChannel]) ? ui.funnelChannel : 'all';
      var fn = (funnelCh !== 'all' ? funnelMap[funnelCh] : (d.funnel || null));
      var funnelStages = (fn && Array.isArray(fn.stages) && fn.stages.length === 4) ? fn.stages : [
        { key: 'publish', label: '发布', value: String(noteRaceMetrics.length), unit: '篇', bad: false },
        { key: 'exposure', label: '曝光', value: expStr, unit: '', bad: false },
        { key: 'click', label: '点击', value: '0.0%', unit: '', bad: false },
        { key: 'order', label: '出单', value: String(totalOrders), unit: '', bad: false },
      ];
      var bnKey = fn && fn.bottleneck ? fn.bottleneck : '';
      var bnReason = fn && fn.reason ? fn.reason : '';
      var bnHintMap = {
        data: '先点「同步」拉回真实曝光与出单',
        publish: '先发今日批次把发布量拉起来',
        exposure: '自动驾驶正换题材探索新流量',
        click: '优先优化封面与标题提升点击',
        order: '检查挂车商品与主图卖点承接',
      };
      var metricsHtml = '<div id="eaFunnelRow">'
        + (funnelChIds.length > 1
          ? '<div class="ea-funnel-ch">'
            + [''].concat(funnelChIds).map(function (cid) {
              var active = funnelCh === (cid || 'all');
              return '<button type="button" class="ea-funnel-ch-btn' + (active ? ' active' : '') + '" data-funnel-ch="' + esc(cid || 'all') + '">'
                + esc(cid ? platformLabel(cid) : '全部') + '</button>';
            }).join('')
            + '</div>'
          : '')
        + '<div class="ea-zen-metrics">'
        + funnelStages.map(function (st, idx) {
          var isBn = bnKey === st.key;
          var isOrder = st.key === 'order';
          var valCls = 'ea-zen-metric-val ea-mono' + (isOrder && !isBn ? ' em' : '');
          var attrs = isOrder
            ? 'data-goto-launch-stage="published" data-goto-race-view="winners"'
            : 'data-goto-launch-stage="published"';
          return (idx > 0 ? '<span class="ea-funnel-arrow">→</span>' : '')
            + '<button type="button" class="ea-zen-metric' + (isBn ? ' is-bad' : '') + '" ' + attrs
            + (st.proxy && st.proxyNote ? ' title="' + esc(st.proxyNote) + '"' : '') + '>'
            + '<span class="' + valCls + '">' + esc(st.value) + (st.unit ? '<span class="ea-zen-metric-unit">' + esc(st.unit) + '</span>' : '') + '</span>'
            + '<span class="ea-zen-metric-lbl">' + esc(st.label) + (st.proxy ? '<span class="ea-proxy-mark">*</span>' : '') + ' <span class="ea-arr">›</span></span>'
            + '</button>';
        }).join('')
        + '</div>'
        + (bnReason
          ? '<div class="ea-funnel-diag"><span>▲ 卡在' + esc(bnKey === 'data' ? '数据' : (bnKey === 'publish' ? '发布' : (bnKey === 'exposure' ? '曝光' : (bnKey === 'click' ? '点击' : '转化')))) + '：' + esc(bnReason) + (bnHintMap[bnKey] ? (' · ' + bnHintMap[bnKey]) : '') + '</span></div>'
          : '')
        + '</div>';

      // Layer 2: Single focal card — Pending Live notes strip (only checked items for today's batch; × removes from today's list without deleting)
      var checkedPendingNotes = pendingNotes.filter(function (q) { return q && q.checked !== false; });
      var isQueueVideoNote = function (q) {
        var nObj = q && q.noteId ? getNote(q.noteId) : null;
        return Boolean(nObj && (nObj.paradigm === '主图视频笔记' || (!nObj.hasLivePhoto && Array.isArray(nObj.liveMedia) && nObj.liveMedia.some(function (m) { return m && m.video; }))));
      };
      var livePendingList = checkedPendingNotes.filter(function (q) {
        return Boolean(q.hasLivePhoto || (q.noteId && (getNote(q.noteId) || {}).hasLivePhoto) || isQueueVideoNote(q));
      });
      var stripQueueList = livePendingList.length > 0 ? livePendingList : checkedPendingNotes;
      var HOME_PENDING_NOTE_LIMIT = 9;
      var stripItems = stripQueueList.slice(0, HOME_PENDING_NOTE_LIMIT).map(function (q) {
        var nObj = q.noteId ? getNote(q.noteId) : null;
        return {
          queueId: q.id,
          noteId: q.noteId || q.productId || '',
          title: (nObj && nObj.title) || q.title || '',
          image: (nObj && nObj.images && nObj.images[0]) || q.image || '001.jpg',
          hasLivePhoto: Boolean(q.hasLivePhoto || (nObj && nObj.hasLivePhoto)),
          isVideoNote: isQueueVideoNote(q),
        };
      });
      var heroCardHtml = '';
      if (authTasks.length > 0) {
        var authTask0 = authTasks[0];
        var authPrompt0 = authTask0.authPrompt || {};
        var authReason = authPrompt0.reason || '浏览器登录失效';
        var authUrl0 = String(authPrompt0.authUrl || '').trim();
        heroCardHtml = '<div id="eaDashTodoCard" class="ea-zen-hero">'
          + '<div class="ea-zen-hero-top">'
          + '<div class="ea-zen-hero-title">需要扫码登录以恢复自动驾驶' + (authReason ? ' · ' + esc(authReason) : '') + '</div>'
          + '<div style="display:flex;align-items:center;gap:6px;flex-shrink:0">'
          + (authUrl0 ? '<a class="ea-btn" href="' + esc(authUrl0) + '" target="_blank" rel="noopener noreferrer">登录页 ↗</a>' : '')
          + '<button type="button" id="eaDashAuthLoginBtn" class="ea-btn primary" data-open-task-session="' + esc(authTask0.taskId) + '" title="打开扫码登录页">去登录</button>'
          + '</div></div></div>';
      } else if (!(d.baseProfiles || []).length) {
        heroCardHtml = '<div id="eaDashTodoCard" class="ea-zen-hero">'
          + '<div class="ea-zen-hero-top">'
          + '<div class="ea-zen-hero-title">上传首款产品实拍图，启动全自动运营</div>'
          + '<button type="button" class="ea-btn primary" data-goto-assets-sub="products">传产品图</button>'
          + '</div></div>';
      } else if (stripItems.length > 0 || pendingNotes.length > 0 || bnKey === 'data') {
        var liveStripIds = stripItems.filter(function (it) { return Boolean(it.hasLivePhoto || it.isVideoNote); }).map(function (it) { return it.noteId; }).filter(Boolean);
        var leftArrowSvg = '<svg width="14" height="44" viewBox="0 0 14 44" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="11 4 3 22 11 40"/></svg>';
        var rightArrowSvg = '<svg width="14" height="44" viewBox="0 0 14 44" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 4 11 22 3 40"/></svg>';
        heroCardHtml = '<div id="eaDashTodoCard" class="ea-zen-hero">'
          + '<div class="ea-zen-hero-top">'
          + '<div class="ea-zen-hero-head">'
          + '<button type="button" class="ea-zen-hero-link" data-goto-launch-stage="pending">'
          + '<div class="ea-zen-hero-title">待发布笔记 <span class="ea-mono" style="color:#059669">' + stripItems.length + '</span> 篇' + (pendingNotes.length > stripItems.length ? ' <span style="font-size:11px;font-weight:400;color:#71717a">/ 共 ' + pendingNotes.length + '</span>' : '') + ' ›</div>'
          + '</button>'
          + '</div>'
          + '<div style="display:flex;align-items:center;gap:8px">'
          + (stripItems.length === 0 && pendingNotes.length > 0
            ? '<button type="button" id="eaDashRestoreStripBtn" class="ea-btn primary" title="将全部待发布笔记恢复到首页清单">恢复</button>'
            : '')
          + (bnKey === 'data'
            ? '<button type="button" id="eaDashSyncBtn" class="ea-btn" title="拉取全渠道最新曝光与出单数据">同步</button>'
            : '')
          + (liveStripIds.length > 0
            ? '<button type="button" id="eaDashBatchPhotosBtn" class="ea-btn" ' + (ui.dashBatchPhotosImporting ? 'disabled' : '') + ' title="将当前待发笔记同步至 iPhone 相簿">' + (ui.dashBatchPhotosImporting ? '入库中…' : '入相册') + '</button>'
            : '')
          + (stripItems.length > 0
            ? '<button type="button" id="eaDashDailyPackQrBtn" class="ea-btn primary" title="手机扫码连续发布当前笔记清单">扫码发</button>'
            : '')
          + '</div></div>'
          + (stripItems.length > 0
            ? '<div class="ea-zen-thumbs-wrap">'
              + '<button type="button" class="ea-zen-arrow" data-zen-scroll="-1">' + leftArrowSvg + '</button>'
              + '<div id="eaZenThumbsTrack" class="ea-zen-thumbs">'
              + stripItems.map(function (it) {
                var img = it.image || '001.jpg';
                return '<div class="ea-zen-thumb-box" data-open-note="' + esc(it.noteId || '') + '" aria-label="' + esc(it.title || '') + '">'
                  + '<img src="' + esc(mediaUrl(img)) + '" alt="" />'
                  + (it.title ? '<span class="ea-zen-thumb-cap">' + esc(it.title) + '</span>' : '')
                  + '<button type="button" class="ea-zen-thumb-del" data-dash-uncheck-queue="' + esc(it.queueId || '') + '" title="移出今日清单（保留在待发布列表）">×</button>'
                  + '</div>';
              }).join('')
              + '</div>'
              + '<button type="button" class="ea-zen-arrow" data-zen-scroll="1">' + rightArrowSvg + '</button>'
              + '</div>'
            : '')
          + '</div>';
      } else {
        heroCardHtml = '<div id="eaDashTodoCard" class="ea-zen-hero" style="padding:26px;align-items:center;text-align:center">'
          + '<div style="font-size:15px;font-weight:600;color:#059669">✓ 今日无需人工介入</div>'
          + '</div>';
      }

      // Layer 3: Natural language command bar + 1-line quiet Agent pulse (expandable: RSI + Tasks + Agent Feed)
      var recentTasksForFeed = (Array.isArray(d.tasks) ? d.tasks : []).filter(Boolean).slice(0, 12);
      var describeFeedTask = function (tk) {
        var r = tk.contextRefs || {};
        var ck = tk.checkpoints || {};
        var isAssemble = tk.command === 'generate_image' && r.mode === 'assemble_note';
        var isGen = tk.command === 'generate_image' && !isAssemble;
        var isPub = tk.command === 'publish_product';
        var isSyncProd = tk.command === 'fetch_metrics' && r.mode === 'sync_products';
        var isSyncData = tk.command === 'fetch_metrics' && r.mode !== 'sync_products';
        var isDelist = tk.command === 'delist_product';
        var runningTxt = isAssemble ? '组装中' : (isPub ? '发布中' : (isSyncProd ? '同步商品' : (isSyncData ? '同步数据' : (isDelist ? '清理中' : '生成中'))));
        var isActive = tk.status === 'pending' || tk.status === 'running' || tk.status === 'waiting_auth';
        var hasAgentSess = Boolean(tk.sessionId);
        var isCancelledTask = tk.status === 'failed' && /已取消/.test(String(tk.error || ''));
        var stTag = tk.status === 'done'
          ? { txt: hasAgentSess ? 'Agent完成' : '已完成', cls: 'ok' }
          : (tk.status === 'needs_fallback' && hasAgentSess
            ? { txt: 'Agent自愈', cls: 'warn' }
            : (isCancelledTask
              ? { txt: '已取消', cls: '' }
              : (tk.status === 'failed' || tk.status === 'needs_fallback'
                ? { txt: '失败', cls: 'err' }
                : (tk.status === 'waiting_auth'
                  ? { txt: '待登录', cls: 'warn' }
                  : (ck.waitingInLiveQueue
                    ? { txt: '排队中', cls: '' }
                    : (ck.rateLimitRetry
                      ? { txt: '退避重试', cls: 'warn' }
                      : (ck.pendingLiveVideo && ck.pendingLiveVideo.historyId ? { txt: '即梦渲染', cls: 'ok' } : { txt: hasAgentSess ? 'Agent执行' : runningTxt, cls: 'ok' })))))));
        var titleLbl = '';
        if (isAssemble) {
          var asmStrat = r.assemblyStrategy === 'case_cover_rotation' ? '换封面' : '原序';
          titleLbl = '组装 · 实况图文（' + asmStrat + '）';
        } else if (isGen) {
          var actLbl = r.liveReplicateEditMode === 'bg_only' || r.liveReplicateEditMode === 'swap_background' ? '换背景' : (r.liveReplicateEditMode === 'swap_hand' ? '换手模' : (r.liveReplicateEditMode === 'add_text' ? '加文案' : '换产品'));
          titleLbl = r.mode === 'regenerate_note_slot'
            ? ('生成 · 第 ' + (Number(r.slotIndex || 0) + 1) + ' 张 · ' + actLbl)
            : ('生成 · ' + (r.customTitle || '实况复刻').slice(0, 18) + ' · ' + actLbl);
        } else if (isPub) {
          var pubPlat = taskPlatformLabel(r.publishPlatform || r.platform, false);
          var pubCnt = Array.isArray(r.queueIds) ? r.queueIds.length : 1;
          titleLbl = r.isProductListing ? ('上架 · ' + pubPlat + '店铺') : ('发布 · ' + pubPlat + '图文（' + pubCnt + '篇）');
        } else if (isSyncProd) {
          var spPlat = taskPlatformLabel(r.syncPlatform || r.platform, true);
          titleLbl = '同步商品 · ' + spPlat;
        } else if (isSyncData) {
          var sdPlat = taskPlatformLabel(r.platform || r.syncPlatform, false);
          titleLbl = '同步数据 · ' + sdPlat;
        } else if (isDelist) {
          titleLbl = '清理 · 零曝光图文';
        } else {
          titleLbl = String(tk.prompt || tk.command || '后台任务').slice(0, 24);
        }
        var lastMsg = (tk.status === 'failed' || tk.status === 'needs_fallback') && tk.error
          ? String(tk.error).slice(0, 56)
          : ((Array.isArray(tk.logs) && tk.logs.length > 0) ? String(tk.logs[tk.logs.length - 1].msg || '').slice(0, 56) : '');
        return {
          kind: 'task',
          ts: String(tk.updatedAt || tk.createdAt || ''),
          isActive: isActive,
          canRetry: Boolean((tk.status === 'failed' || tk.status === 'needs_fallback') && !isCancelledTask),
          taskId: tk.taskId,
          sessionId: String(tk.sessionId || '').trim(),
          stTag: stTag,
          title: titleLbl,
          msg: lastMsg,
        };
      };
      var timelineItems = recentTasksForFeed.map(describeFeedTask)
        .concat(feedItems.map(function (f) {
          return { kind: 'feed', ts: String(f.ts || ''), isActive: false, msg: String(f.msg || '') };
        }))
        .sort(function (a, b) {
          if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
          return String(b.ts || '').localeCompare(String(a.ts || ''));
        })
        .slice(0, 16);

      var firstTimeline = timelineItems[0] || null;
      var latestPulse = activeTasks.length > 0
        ? ('执行中：' + describeFeedTask(activeTasks[0]).title + (describeFeedTask(activeTasks[0]).msg ? (' · ' + describeFeedTask(activeTasks[0]).msg) : ''))
        : (firstTimeline
          ? ((firstTimeline.ts ? fmtLocalTime(firstTimeline.ts, false) + ' ' : '') + (firstTimeline.kind === 'task' ? (firstTimeline.title + '（' + firstTimeline.stTag.txt + '）') : firstTimeline.msg))
          : (ap.currentStatusText || 'Agent 待命中'));

      // Layer 3: DeepSeek Harness-style Multimodal Composer + 1-line quiet Agent pulse
      var dc = ui.dashComp || { mode: 'auto', refLives: [], refProductImages: [] };
      var curRefLives = Array.isArray(dc.refLives) ? dc.refLives.filter(function (x) { return x && x.video; }) : [];
      var isLiveCompMode = dc.mode !== 'auto' || curRefLives.length > 0;
      var effLiveEditMode = dc.mode === 'auto' ? 'product_only' : dc.mode;
      var mcGlobal = (d && d.modelConfig) || {};
      var vidModelsList = [
        ['dreamina_seedance_40_vision', 'Seedance 2.0 Fast VIP'],
        ['dreamina_seedance_40_pro', 'Seedance 2.0 VIP'],
        ['dreamina_seedance_20_fast', 'Seedance 2.0 Fast'],
        ['dreamina_seedance_20_pro', 'Seedance 2.0'],
      ];
      var curVidModel = dc.videoModel || mcGlobal.videoModel || 'dreamina_seedance_40_vision';
      var curVidRes = dc.videoResolution || mcGlobal.videoResolution || '720p';
      var curVidModelLbl = (vidModelsList.find(function (x) { return x[0] === curVidModel; }) || vidModelsList[0])[1];
      var llmModelsList = (ui.llmMeta && Array.isArray(ui.llmMeta.models) && ui.llmMeta.models.length > 0)
        ? ui.llmMeta.models
        : [{ key: '', label: '默认大模型' }];
      var curLlmKey = dc.llmModelKey !== '' ? dc.llmModelKey : (mcGlobal.copyModelKey || '');
      var curLlmLbl = (llmModelsList.find(function (lm) { return lm && lm.key === curLlmKey; }) || {}).label || '默认大模型';

      var modeMetaMap = {
        auto: { icon: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="M9 12l2 2 4-4"/></svg>', label: '智能指令', desc: '自然语言巡航、调规则、同步数据' },
        product_only: { icon: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/></svg>', label: '换产品', desc: '保留原实况动作与场景，替换为你的产品' },
        bg_only: { icon: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>', label: '换背景', desc: '保留商品与手部不变，替换为实拍背景' },
        hand_only: { icon: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M18 11V6a2 2 0 0 0-2-2 2 2 0 0 0-2 2v0"/><path d="M14 10V4a2 2 0 0 0-2-2 2 2 0 0 0-2 2v2"/><path d="M10 10.5V6a2 2 0 0 0-2-2 2 2 0 0 0-2 2v8"/><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"/></svg>', label: '换手模', desc: '只替换画面中的手部，商品与背景不变' },
      };
      var curModeMeta = modeMetaMap[dc.mode] || modeMetaMap.auto;

      // Build reference pools for swap picker & '@' mention (参考 Live 仅来源于案例中的全部实况图，排除静态图)
      var caseLivePoolObj = buildCaseLivePool(d);
      var livePoolGroups = caseLivePoolObj.groups;
      var livePool = caseLivePoolObj.flat;
      var bgPool = (Array.isArray(d.sceneLibrary) ? d.sceneLibrary : []).filter(function (s) { return s && s.image && s.assetKind !== 'pain' && s.assetKind !== 'hand'; });
      var handPool = (Array.isArray(d.sceneLibrary) ? d.sceneLibrary : []).filter(function (s) { return s && s.image && s.assetKind === 'hand'; });
      var prodImgGroupsObj = buildProductImgGroups(d);
      var prodImgGroups = prodImgGroupsObj.groups;
      var prodImgPool = prodImgGroupsObj.flat;

      // Auto-resolve required slots when in Live-gen mode (never empty, click to swap/multi-select, cannot delete required slots)
      var effRefLives = curRefLives.length > 0 ? curRefLives : (isLiveCompMode && livePool[0] ? [livePool[0]] : []);
      var effRefLiveIds = {};
      effRefLives.forEach(function (lv) { if (lv && lv.id) effRefLiveIds[lv.id] = true; });
      var effProdImgs = (Array.isArray(dc.refProductImages) && dc.refProductImages.length > 0)
        ? dc.refProductImages
        : (isLiveCompMode && effLiveEditMode === 'product_only' && prodImgPool[0] ? [prodImgPool[0].image] : []);
      var effBgObj = dc.refSceneId
        ? bgPool.find(function (s) { return s.id === dc.refSceneId; })
        : (isLiveCompMode && effLiveEditMode === 'bg_only' ? (bgPool[0] || null) : null);
      var effHandObj = dc.refHandId
        ? handPool.find(function (s) { return s.id === dc.refHandId; })
        : (isLiveCompMode && effLiveEditMode === 'hand_only' ? (handPool[0] || null) : null);

      // Attached chips row (required chips are click-to-swap with ▾, no redundant tooltips)
      var attachedChips = [];
      if (isLiveCompMode) {
        if (effRefLives.length > 0) {
          var firstLv = effRefLives[0];
          var lvChipTitle = effRefLives.length === 1
            ? (firstLv.title || '实况视频')
            : ('已选 ' + effRefLives.length + ' 张实况');
          attachedChips.push('<button type="button" class="ea-dsh-chip' + (dc.swapSlot === 'live' ? ' active' : '') + '" data-dash-open-swap="live">'
            + (firstLv.image ? '<img src="' + esc(mediaUrl(firstLv.image)) + '" alt="" />' : '')
            + '<span class="ea-dsh-chip-role">参考Live</span>'
            + '<span class="ea-dsh-chip-name">' + esc(lvChipTitle) + '</span>'
            + '<span class="ea-dsh-chip-swap">▾</span></button>');
        } else {
          attachedChips.push('<button type="button" class="ea-dsh-chip' + (dc.swapSlot === 'live' ? ' active' : '') + '" data-dash-open-swap="live">'
            + '<span class="ea-dsh-chip-role">参考Live</span><span class="ea-dsh-chip-name" style="color:#71717a">点击选择</span><span class="ea-dsh-chip-swap">▾</span></button>');
        }
        if (effLiveEditMode === 'product_only') {
          if (effProdImgs.length > 0) {
            var pMeta0 = prodImgPool.find(function (pi) { return pi.image === effProdImgs[0]; });
            var prodChipTitle = effProdImgs.length === 1
              ? ((pMeta0 && pMeta0.profileName) || effProdImgs[0].slice(0, 12))
              : ('已选 ' + effProdImgs.length + ' 张产品图');
            attachedChips.push('<button type="button" class="ea-dsh-chip' + (dc.swapSlot === 'product' ? ' active' : '') + '" data-dash-open-swap="product">'
              + '<img src="' + esc(mediaUrl(effProdImgs[0])) + '" alt="" />'
              + '<span class="ea-dsh-chip-role">产品</span>'
              + '<span class="ea-dsh-chip-name">' + esc(prodChipTitle) + '</span>'
              + '<span class="ea-dsh-chip-swap">▾</span></button>');
          } else {
            attachedChips.push('<button type="button" class="ea-dsh-chip' + (dc.swapSlot === 'product' ? ' active' : '') + '" data-dash-open-swap="product">'
              + '<span class="ea-dsh-chip-role">产品</span><span class="ea-dsh-chip-name" style="color:#71717a">点击选择</span><span class="ea-dsh-chip-swap">▾</span></button>');
          }
        } else if (effLiveEditMode === 'bg_only') {
          if (effBgObj) {
            attachedChips.push('<button type="button" class="ea-dsh-chip' + (dc.swapSlot === 'bg' ? ' active' : '') + '" data-dash-open-swap="bg">'
              + '<img src="' + esc(mediaUrl(effBgObj.image)) + '" alt="" />'
              + '<span class="ea-dsh-chip-role">背景</span>'
              + '<span class="ea-dsh-chip-name">' + esc(effBgObj.name || '实拍背景') + '</span>'
              + '<span class="ea-dsh-chip-swap">▾</span></button>');
          } else {
            attachedChips.push('<button type="button" class="ea-dsh-chip' + (dc.swapSlot === 'bg' ? ' active' : '') + '" data-dash-open-swap="bg">'
              + '<span class="ea-dsh-chip-role">背景</span><span class="ea-dsh-chip-name" style="color:#71717a">点击选择</span><span class="ea-dsh-chip-swap">▾</span></button>');
          }
        } else if (effLiveEditMode === 'hand_only') {
          if (effHandObj) {
            attachedChips.push('<button type="button" class="ea-dsh-chip' + (dc.swapSlot === 'hand' ? ' active' : '') + '" data-dash-open-swap="hand">'
              + '<img src="' + esc(mediaUrl(effHandObj.image)) + '" alt="" />'
              + '<span class="ea-dsh-chip-role">手模</span>'
              + '<span class="ea-dsh-chip-name">' + esc(effHandObj.name || '手模参考') + '</span>'
              + '<span class="ea-dsh-chip-swap">▾</span></button>');
          } else {
            attachedChips.push('<button type="button" class="ea-dsh-chip' + (dc.swapSlot === 'hand' ? ' active' : '') + '" data-dash-open-swap="hand">'
              + '<span class="ea-dsh-chip-role">手模</span><span class="ea-dsh-chip-name" style="color:#71717a">点击选择</span><span class="ea-dsh-chip-swap">▾</span></button>');
          }
        }
      }

      // Slash '/' or Mention '@' autocomplete popup
      var rawCmdTxt = String(ui.apCommandText || '');
      var slashMatch = (!dc.cmdFilled && rawCmdTxt.startsWith('/')) ? rawCmdTxt.slice(1).trim().toLowerCase() : null;
      var mentionMatch = (function () {
        var m = rawCmdTxt.match(/@([^\s@]*)$/);
        return m ? m[1].toLowerCase() : null;
      })();
      var slashCatalog = [
        { key: 'patrol', label: '/立即巡航', desc: '立刻执行一轮自动驾驶巡航', action: 'cmd:立即巡航' },
        { key: 'sync', label: '/同步数据', desc: '抓取' + channelText(' / ') + '最新曝光与出单', action: 'cmd:同步数据' },
        { key: 'assemble', label: '/自动组图文', desc: '0积分用现有 Live 资产组装新图文', action: 'cmd:帮我用现有素材组一篇图文' },
        { key: 'quota', label: '/每天造6条Live', desc: '设置自动驾驶每日 Live 生成目标', action: 'cmd:每天造 6 条 Live' },
        { key: 'mode_prod', label: '/换产品造Live', desc: '切到换产品模式快捷生成 Live', action: 'mode:product_only' },
      ];
      var inlineAutoPopHtml = '';
      if (slashMatch !== null) {
        var matchedSlash = slashCatalog.filter(function (sc) {
          return !slashMatch || sc.label.toLowerCase().includes(slashMatch) || sc.desc.toLowerCase().includes(slashMatch);
        });
        if (matchedSlash.length > 0) {
          inlineAutoPopHtml = '<div class="ea-dsh-slash-pop">'
            + matchedSlash.map(function (sc) {
              return '<button type="button" class="ea-dsh-menu-item" data-dash-slash="' + esc(sc.action) + '">'
                + '<span style="font-weight:600;color:#18181b">' + esc(sc.label) + '</span>'
                + '<span style="font-size:11px;color:#71717a">' + esc(sc.desc) + '</span></button>';
            }).join('')
            + '</div>';
        }
      } else if (mentionMatch !== null) {
        var mCandidates = [];
        livePool.forEach(function (lv) {
          if (!mentionMatch || String(lv.title || '').toLowerCase().includes(mentionMatch)) {
            mCandidates.push({ kind: 'live', id: lv.id, title: lv.title, image: lv.image, tag: '参考Live' });
          }
        });
        prodImgPool.slice(0, 12).forEach(function (pi) {
          if (!mentionMatch || String(pi.profileName || '').toLowerCase().includes(mentionMatch)) {
            mCandidates.push({ kind: 'prod', id: pi.profileId + '::' + pi.image, title: pi.profileName, image: pi.image, tag: '产品图' });
          }
        });
        if (mCandidates.length > 0) {
          inlineAutoPopHtml = '<div class="ea-dsh-slash-pop">'
            + mCandidates.slice(0, 10).map(function (mc) {
              return '<button type="button" class="ea-dsh-menu-item" data-dash-mention="' + esc(mc.kind + '|' + mc.id) + '">'
                + '<span style="display:inline-flex;align-items:center;gap:8px;min-width:0">'
                + (mc.image ? '<img src="' + esc(mediaUrl(mc.image)) + '" style="width:22px;height:22px;border-radius:5px;object-fit:cover;flex-shrink:0" alt="" />' : '')
                + '<span style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">' + esc(mc.title) + '</span></span>'
                + '<span class="ea-tag" style="flex-shrink:0">' + esc(mc.tag) + '</span></button>';
            }).join('')
            + '</div>';
        }
      }

      // '+' DeepSeek Harness Command Palette (添加 + 指令, zero mode/swap clutter)
      var plusPopHtml = '';
      if (dc.plusOpen) {
        var palIcons = {
          live: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><polygon points="10 8 16 12 10 16 10 8"/></svg>',
          product: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/></svg>',
          bg: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>',
          hand: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M18 11V6a2 2 0 0 0-2-2 2 2 0 0 0-2 2v0"/><path d="M14 10V4a2 2 0 0 0-2-2 2 2 0 0 0-2 2v2"/><path d="M10 10.5V6a2 2 0 0 0-2-2 2 2 0 0 0-2 2v8"/><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"/></svg>',
          patrol: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15 14"/></svg>',
          sync: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>',
          assemble: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/></svg>',
          target: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.5"/></svg>',
        };
        var palRow = function (attr, ic, name, slug, desc) {
          return '<button type="button" class="ea-dsh-pal-row" ' + attr + '>'
            + '<span class="ea-dsh-pal-l"><span class="ea-dsh-pal-ic">' + ic + '</span>'
            + '<span class="ea-dsh-pal-name">' + esc(name) + '</span>'
            + '<span class="ea-dsh-pal-slug">' + esc(slug) + '</span></span>'
            + '<span class="ea-dsh-pal-desc">' + esc(desc) + '</span></button>';
        };
        plusPopHtml = '<div id="eaDashPlusPop" class="ea-dsh-pal">'
          + '<div class="ea-dsh-pal-sec">添加</div>'
          + palRow('data-dash-add-action="live"', palIcons.live, '参考 Live', 'live', '上传或导入实况图 / 视频到素材库')
          + palRow('data-dash-add-action="product"', palIcons.product, '产品', 'product', '上传产品实拍图用于换产品参考')
          + '<div class="ea-dsh-pal-sec">指令</div>'
          + palRow('data-dash-slash="cmd:立即巡航"', palIcons.patrol, '巡航', 'patrol', '立即执行一轮自动驾驶巡航')
          + palRow('data-dash-slash="cmd:同步数据"', palIcons.sync, '同步', 'sync', '抓取' + channelText('与') + '最新曝光与出单')
          + palRow('data-dash-slash="cmd:帮我用现有素材组一篇图文"', palIcons.assemble, '组图文', 'assemble', '0 积分用现有 Live 资产组装图文')
          + palRow('data-dash-slash="cmd:每天造 6 条 Live"', palIcons.target, '目标', 'target', '设置每日自动生成 Live 资产目标')
          + '</div>';
      }

      // Focused Swap / Multi-Select Picker Popover (opened when clicking a mounted chip)
      var swapPopHtml = '';
      if (dc.swapSlot) {
        var swTitle = dc.swapSlot === 'live' ? ('选择案例实况图（已选 ' + effRefLives.length + ' 张）')
          : (dc.swapSlot === 'product' ? ('选择产品图（已选 ' + effProdImgs.length + '/4 张）')
            : (dc.swapSlot === 'bg' ? '更换背景图' : '更换手模图'));
        var swBodyHtml = '';
        if (dc.swapSlot === 'live') {
          var grpsHtml = livePoolGroups.length > 0
            ? '<div style="display:flex;flex-direction:column;gap:10px;max-height:280px;overflow-y:auto;padding-right:2px">'
              + livePoolGroups.map(function (grp) {
                var selInGrp = grp.items.filter(function (it) { return Boolean(effRefLiveIds[it.id]); }).length;
                var allInGrp = selInGrp === grp.items.length;
                var partInGrp = selInGrp > 0 && !allInGrp;
                return '<div class="ea-dsh-case-grp">'
                  + '<div class="ea-dsh-case-grp-hd">'
                  + '<button type="button" class="ea-dsh-case-chk" data-dash-toggle-case-lives="' + esc(grp.caseId) + '">'
                  + '<span class="ea-dsh-case-box' + (allInGrp ? ' on' : (partInGrp ? ' part' : '')) + '">' + (allInGrp ? '✓' : (partInGrp ? '–' : '')) + '</span>'
                  + '<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(grp.caseTitle) + '</span>'
                  + '<span class="ea-mono" style="font-size:10.5px;color:#a1a1aa;flex-shrink:0">' + selInGrp + '/' + grp.items.length + '</span>'
                  + '</button>'
                  + '</div>'
                  + '<div class="ea-dsh-pick-strip">'
                  + grp.items.map(function (lv) {
                    var isA = Boolean(effRefLiveIds[lv.id]);
                    return '<button type="button" class="ea-dsh-pick-item' + (isA ? ' active' : '') + '" data-dash-pick-live="' + esc(lv.id) + '">'
                      + '<img class="ea-dsh-pick-thumb" src="' + esc(mediaUrl(lv.image || '001.jpg')) + '" alt="" />'
                      + (isA ? '<span class="ea-dsh-pick-chk">✓</span>' : '')
                      + '<span class="ea-dsh-pick-lbl">实况 #' + lv.liveOrder + '</span></button>';
                  }).join('')
                  + '</div></div>';
              }).join('')
              + '</div>'
            : '<div style="font-size:12px;color:#a1a1aa;padding:8px 0">暂无案例实况图</div>';
          swBodyHtml = grpsHtml
            + '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding-top:4px">'
            + '<button type="button" class="ea-btn ghost xs" data-dash-add-action="live">+ 上传实况</button>'
            + (livePool.length > 1
              ? '<div style="display:inline-flex;gap:4px">'
                + '<button type="button" class="ea-btn ghost xs" data-dash-live-batch-sel="all">全选 (' + livePool.length + ')</button>'
                + '<button type="button" class="ea-btn ghost xs" data-dash-live-batch-sel="one">仅留1张</button>'
                + '</div>'
              : '')
            + '</div>';
        } else if (dc.swapSlot === 'product') {
          var pGrpsHtml = prodImgGroups.length > 0
            ? '<div style="display:flex;flex-direction:column;gap:10px;max-height:280px;overflow-y:auto;padding-right:2px">'
              + prodImgGroups.map(function (grp) {
                var selInGrp = grp.items.filter(function (it) { return effProdImgs.indexOf(it.image) >= 0; }).length;
                var allInGrp = selInGrp > 0 && selInGrp === Math.min(4, grp.items.length);
                var partInGrp = selInGrp > 0 && !allInGrp;
                return '<div class="ea-dsh-case-grp">'
                  + '<div class="ea-dsh-case-grp-hd">'
                  + '<button type="button" class="ea-dsh-case-chk" data-dash-toggle-prod-group="' + esc(grp.profileId) + '">'
                  + '<span class="ea-dsh-case-box' + (allInGrp ? ' on' : (partInGrp ? ' part' : '')) + '">' + (allInGrp ? '✓' : (partInGrp ? '–' : '')) + '</span>'
                  + '<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(grp.profileName) + '</span>'
                  + '<span class="ea-mono" style="font-size:10.5px;color:#a1a1aa;flex-shrink:0">' + selInGrp + '/' + grp.items.length + '</span>'
                  + '</button>'
                  + '</div>'
                  + '<div class="ea-dsh-pick-strip">'
                  + grp.items.map(function (pi) {
                    var isA = effProdImgs.indexOf(pi.image) >= 0;
                    return '<button type="button" class="ea-dsh-pick-item' + (isA ? ' active' : '') + '" data-dash-pick-prod="' + esc(pi.profileId + '::' + pi.image) + '">'
                      + '<img class="ea-dsh-pick-thumb" src="' + esc(mediaUrl(pi.image)) + '" alt="" />'
                      + (isA ? '<span class="ea-dsh-pick-chk">✓</span>' : '')
                      + '<span class="ea-dsh-pick-lbl">图 #' + pi.order + '</span></button>';
                  }).join('')
                  + '</div></div>';
              }).join('')
              + '</div>'
            : '<div style="font-size:12px;color:#a1a1aa;padding:8px 0">暂无产品图</div>';
          swBodyHtml = pGrpsHtml
            + '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding-top:4px">'
            + '<button type="button" class="ea-btn ghost xs" data-dash-add-action="product">+ 上传产品图</button>'
            + (effProdImgs.length > 1
              ? '<button type="button" class="ea-btn ghost xs" data-dash-prod-batch-sel="one">仅留1张</button>'
              : '')
            + '</div>';
        } else if (dc.swapSlot === 'bg') {
          swBodyHtml = '<div class="ea-dsh-pick-strip">'
            + bgPool.slice(0, 20).map(function (bg) {
              var isA = effBgObj && effBgObj.id === bg.id;
              return '<button type="button" class="ea-dsh-pick-item' + (isA ? ' active' : '') + '" data-dash-pick-bg="' + esc(bg.id) + '">'
                + '<img class="ea-dsh-pick-thumb" src="' + esc(mediaUrl(bg.image)) + '" alt="" />'
                + (isA ? '<span class="ea-dsh-pick-chk">✓</span>' : '')
                + '<span class="ea-dsh-pick-lbl">' + esc(bg.name || '背景') + '</span></button>';
            }).join('')
            + '<button type="button" class="ea-dsh-upload-tile" data-dash-add-action="bg"><span style="font-size:16px">+</span><span>传背景</span></button>'
            + '</div>';
        } else if (dc.swapSlot === 'hand') {
          swBodyHtml = '<div class="ea-dsh-pick-strip">'
            + handPool.slice(0, 20).map(function (hd) {
              var isA = effHandObj && effHandObj.id === hd.id;
              return '<button type="button" class="ea-dsh-pick-item' + (isA ? ' active' : '') + '" data-dash-pick-hand="' + esc(hd.id) + '">'
                + '<img class="ea-dsh-pick-thumb" src="' + esc(mediaUrl(hd.image)) + '" alt="" />'
                + (isA ? '<span class="ea-dsh-pick-chk">✓</span>' : '')
                + '<span class="ea-dsh-pick-lbl">' + esc(hd.name || '手模') + '</span></button>';
            }).join('')
            + '<button type="button" class="ea-dsh-upload-tile" data-dash-add-action="hand"><span style="font-size:16px">+</span><span>传手模</span></button>'
            + '</div>';
        }
        swapPopHtml = '<div id="eaDashSwapPop" class="ea-dsh-pop">'
          + '<div style="display:flex;align-items:center;justify-content:space-between">'
          + '<span style="font-size:12px;font-weight:600;color:#18181b">' + esc(swTitle) + '</span>'
          + '<button type="button" class="ea-btn ghost xs" data-dash-open-swap="">完成</button></div>'
          + swBodyHtml + '</div>';
      }

      // Mode dropdown menu (极简主义：首屏仅保留「智能指令 | 换产品」两条最高 ROI 模式)
      var modeMenuHtml = dc.modeMenuOpen
        ? '<div id="eaDashModeMenu" class="ea-dsh-menu" style="left:38px">'
          + ['auto', 'product_only'].map(function (mk) {
            var mm = modeMetaMap[mk];
            return '<button type="button" class="ea-dsh-menu-item' + (dc.mode === mk ? ' active' : '') + '" data-dash-set-mode="' + mk + '">'
              + '<span style="display:inline-flex;align-items:center;gap:7px">' + mm.icon + '<span>' + mm.label + '</span></span>'
              + (dc.mode === mk ? '<span style="color:#059669">✓</span>' : '')
              + '</button>';
          }).join('')
          + '</div>'
        : '';

      // Model dropdown menu (linked to active mode!)
      var modelMenuHtml = '';
      if (dc.modelMenuOpen) {
        if (isLiveCompMode) {
          modelMenuHtml = '<div id="eaDashModelMenu" class="ea-dsh-menu right">'
            + '<div style="padding:4px 8px;font-size:10.5px;color:#a1a1aa">即梦视频模型</div>'
            + vidModelsList.map(function (vm) {
              return '<button type="button" class="ea-dsh-menu-item' + (curVidModel === vm[0] ? ' active' : '') + '" data-dash-set-vmodel="' + esc(vm[0]) + '">'
                + '<span>' + esc(vm[1]) + '</span>' + (curVidModel === vm[0] ? '<span style="color:#059669">✓</span>' : '') + '</button>';
            }).join('')
            + '<div style="height:1px;background:#f4f4f5;margin:4px 0"></div>'
            + '<div style="display:flex;align-items:center;justify-content:space-between;padding:4px 8px">'
            + '<span style="font-size:11px;color:#71717a">分辨率</span>'
            + '<div style="display:inline-flex;gap:4px">'
            + ['720p', '480p'].map(function (rv) {
              return '<button type="button" class="ea-btn xs ' + (curVidRes === rv ? 'primary' : 'ghost') + '" data-dash-set-vres="' + rv + '">' + rv.toUpperCase() + '</button>';
            }).join('')
            + '</div></div></div>';
        } else {
          modelMenuHtml = '<div id="eaDashModelMenu" class="ea-dsh-menu right">'
            + '<div style="padding:4px 8px;font-size:10.5px;color:#a1a1aa">对话与指令模型</div>'
            + llmModelsList.map(function (lm) {
              if (!lm) return '';
              var isAct = curLlmKey === (lm.key || '');
              return '<button type="button" class="ea-dsh-menu-item' + (isAct ? ' active' : '') + '" data-dash-set-llm="' + esc(lm.key || '') + '">'
                + '<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(lm.label || lm.model || '默认模型') + '</span>'
                + (isAct ? '<span style="color:#059669;flex-shrink:0">✓</span>' : '') + '</button>';
            }).join('')
            + '</div>';
        }
      }

      var canSendNow = !ui.apCommandSending && !dc.uploading && (Boolean(rawCmdTxt.trim()) || isLiveCompMode);
      var composerPlaceholder = isLiveCompMode
        ? ''
        : '描述你想要执行的指令，/ 调用指令，@ 引用资产，或点 + 快捷造 Live';
      var isCmdTextBlue = Boolean(rawCmdTxt.trim() && (rawCmdTxt.trim().startsWith('/') || dc.cmdFilled));
      var chevDownSvg = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>';
      var sendUpSvg = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>';

      var cmdAndPulseHtml = '<div style="display:flex;flex-direction:column;gap:10px">'
        + '<div id="eaApCommandBar" class="ea-dsh-wrap">'
        + inlineAutoPopHtml
        + plusPopHtml
        + swapPopHtml
        + modeMenuHtml
        + modelMenuHtml
        + '<div class="ea-dsh-box">'
        + '<div style="display:flex;flex-direction:column;gap:6px">'
        + (attachedChips.length > 0 ? '<div class="ea-dsh-chips">' + attachedChips.join('') + '</div>' : '')
        + '<textarea id="eaApCommandInput" class="ea-dsh-ta' + (isLiveCompMode ? ' compact' : '') + (isCmdTextBlue ? ' is-cmd' : '') + '" rows="' + (isLiveCompMode ? '1' : '2') + '" placeholder="' + esc(composerPlaceholder) + '">' + esc(ui.apCommandText || '') + '</textarea>'
        + '</div>'
        + '<div class="ea-dsh-foot">'
        + '<div class="ea-dsh-foot-l">'
        + '<button type="button" id="eaDashPlusBtn" class="ea-dsh-plus' + (dc.plusOpen ? ' open' : '') + '" title="添加 / 指令">' + (dc.uploading ? '…' : '+') + '</button>'
        + (dc.plusOpen
          ? '<span class="ea-dsh-plus-hint">选择要添加的素材或指令</span>'
          : '<button type="button" id="eaDashModeBtn" class="ea-dsh-trigger' + (dc.modeMenuOpen ? ' open' : '') + '">' + curModeMeta.icon + '<span>' + esc(curModeMeta.label) + '</span>' + chevDownSvg + '</button>')
        + '</div>'
        + '<div class="ea-dsh-foot-r">'
        + '<button type="button" id="eaDashModelBtn" class="ea-dsh-trigger muted' + (dc.modelMenuOpen ? ' open' : '') + '">'
        + '<span>' + esc(isLiveCompMode ? (curVidModelLbl + ' · ' + curVidRes.toUpperCase()) : curLlmLbl) + '</span>' + chevDownSvg + '</button>'
        + '<button type="button" id="eaApCommandSendBtn" class="ea-dsh-send' + (canSendNow ? ' ready' : '') + '" ' + (ui.apCommandSending || dc.uploading ? 'disabled' : '') + ' title="' + (isLiveCompMode ? '生成 (Enter)' : '发送 (Enter)') + '">'
        + (ui.apCommandSending ? ICONS.loader : sendUpSvg) + '</button>'
        + '</div></div></div>'
        + '<input id="eaDashUploadLiveInput" type="file" accept="video/*,image/*,.heic,.heif,.zip,.pvt.zip" style="display:none" />'
        + '<input id="eaDashUploadRefInput" type="file" accept="image/*" style="display:none" />'
        + '</div>'
        + '<div id="eaDashFeedCard" style="display:flex;flex-direction:column;gap:0">'
        + '<div class="ea-zen-pulse">'
        + '<div style="display:flex;align-items:center;gap:8px;min-width:0;flex:1">'
        + '<span style="width:6px;height:6px;border-radius:999px;background:' + (ap.enabled || activeTasks.length > 0 ? '#10b981' : '#a1a1aa') + ';flex-shrink:0"></span>'
        + '<span style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">' + esc(latestPulse) + '</span>'
        + '</div>'
        + '<div style="display:flex;align-items:center;gap:6px;flex-shrink:0">'
        + '<button type="button" id="eaApTickBtn" class="ea-btn ghost xs" ' + (ui.apTicking ? 'disabled' : '') + '>' + (ui.apTicking ? '巡航中' : '立即巡航') + '</button>'
        + '<button type="button" id="eaToggleDashFeedBtn" class="ea-btn ghost xs">' + (ui.dashFeedExpanded ? '收起 ▴' : ('动态 ' + timelineItems.length + ' ▾')) + '</button>'
        + '</div></div>'
        + (ui.dashFeedExpanded
          ? '<div class="ea-todo-card" style="margin-top:8px">'
            + '<div id="eaRaceActionBar" style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:10px 14px;border-bottom:1px solid #f4f4f5;background:#fafafa;font-size:12px">'
            + '<span style="font-size:11.5px;color:#71717a;font-weight:500" title="' + esc('待关联 ' + Number((actSummary && actSummary.unlinkedCount) || 0) + ' · 待绑定 ' + Number((actSummary && actSummary.orphanCount) || 0) + ' · 待同步 ' + Number((actSummary && actSummary.syncPendingCount) || 0)) + '">RSI 迭代信号</span>'
            + '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">'
            + '<button type="button" class="ea-btn xs" style="border-color:#a7f3d0;background:#ecfdf5;color:#047857" data-race-action-filter="chase" title="' + esc(chaseSignalTitle) + '">追变体 <span class="ea-mono">' + chaseNoteCnt + '</span></button>'
            + '<button type="button" class="ea-btn xs" style="border-color:#e4e4e7;background:#fff;color:#3f3f46" data-race-action-filter="switch" title="' + esc(switchSignalTitle) + '">待改图 <span class="ea-mono">' + switchNoteCnt + '</span></button>'
            + '<button type="button" class="ea-btn xs" style="' + (cleanNoteCnt > 0 ? 'border-color:#fecdd3;background:#fff1f2;color:#be123c' : 'border-color:#e4e4e7;background:#fff;color:#3f3f46') + '" data-race-action-filter="zero" title="' + esc(cleanSignalTitle) + '">待清理 <span class="ea-mono">' + cleanNoteCnt + '</span></button>'
            + '</div></div>'
            + (winnerLiveAssets.length > 0
              ? '<div id="eaRaceWinnerMediaBar" style="display:flex;flex-direction:column;gap:8px;padding:10px 14px;border-bottom:1px solid #f4f4f5;background:#fff">'
                + '<span style="font-size:11.5px;font-weight:600;color:#18181b">赢家 Live 资产 <span class="ea-mono" style="color:#059669">' + winnerLiveAssets.length + '</span></span>'
                + '<div style="display:flex;gap:8px;overflow-x:auto;padding-bottom:2px">'
                + winnerLiveAssets.map(function (wm) {
                  var wmExp = Number(wm.totalExposure || 0);
                  var wmBrowse = Number(wm.totalBrowse || 0);
                  var wmProxy = wmExp <= 0 && wmBrowse > 0;
                  var wmInter = Number(wm.totalEngagement || 0);
                  var wmStats = (wmProxy ? ('观看 ' + wmBrowse + '*') : ('曝光 ' + wmExp))
                    + ' · 出单 ' + Number(wm.totalOrders || 0)
                    + (wmInter > 0 ? (' · 互动 ' + wmInter) : '');
                  return '<div style="display:flex;align-items:center;gap:8px;padding:6px 10px 6px 6px;border-radius:10px;background:#fafafa;border:1px solid #f0f0f3;flex-shrink:0;min-width:200px">'
                    + '<img src="' + esc(mediaUrl(wm.image || '001.jpg')) + '" style="width:32px;height:42px;object-fit:cover;border-radius:6px;flex-shrink:0" alt="" />'
                    + '<div style="min-width:0;flex:1">'
                    + '<div style="font-size:11.5px;font-weight:500;color:#18181b;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:116px">' + esc(wm.title || wm.video || wm.image) + '</div>'
                    + '<div style="font-size:10px;color:#059669;margin-top:2px" class="ea-mono"' + (wmProxy ? ' title="代理指标：千帆观看 browse，非曝光"' : '') + '>' + esc(wmStats) + '</div>'
                    + '<div style="display:flex;gap:4px;margin-top:4px">'
                    + '<button type="button" class="ea-btn xs" data-replicate-media="' + esc(wm.id) + '">造Live</button>'
                    + '<button type="button" class="ea-btn xs primary" data-quick-assemble-media="' + esc(wm.id) + '">组图文</button>'
                    + '</div></div></div>';
                }).join('')
                + '</div></div>'
              : '')
            + (timelineItems.length > 0
              ? timelineItems.map(function (it) {
                var timeStr = it.ts ? fmtLocalTime(it.ts, true) : '--:--';
                if (it.kind === 'task') {
                  return '<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:9px 14px;border-bottom:1px solid #f4f4f5;font-size:12px">'
                    + '<div style="display:flex;align-items:center;gap:8px;min-width:0;flex:1">'
                    + '<span class="ea-mono" style="color:#a1a1aa;flex-shrink:0">' + esc(timeStr) + '</span>'
                    + '<span class="ea-tag ' + it.stTag.cls + '" style="flex-shrink:0">' + esc(it.stTag.txt) + '</span>'
                    + '<div style="min-width:0;flex:1;display:flex;align-items:baseline;gap:6px;overflow:hidden">'
                    + '<span style="font-weight:500;color:#18181b;white-space:nowrap;flex-shrink:0">' + esc(it.title) + '</span>'
                    + (it.msg ? '<span style="color:#71717a;font-size:11.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(it.msg) + '</span>' : '')
                    + '</div></div>'
                    + '<div style="display:flex;align-items:center;gap:4px;flex-shrink:0">'
                    + (it.canRetry ? '<button type="button" class="ea-btn ghost xs" data-retry-failed-task="' + esc(it.taskId) + '" title="从断点重试">重试</button>' : '')
                    + '<button type="button" class="ea-btn ghost xs" data-open-task-session="' + esc(it.taskId) + '">查看</button>'
                    + (it.isActive ? '<button type="button" class="ea-btn ghost xs" data-cancel-gen-task="' + esc(it.taskId) + '" title="取消任务">×</button>' : '')
                    + '</div></div>';
                }
                return '<div style="display:flex;align-items:center;gap:8px;padding:9px 14px;border-bottom:1px solid #f4f4f5;font-size:12px">'
                  + '<span class="ea-mono" style="color:#a1a1aa;flex-shrink:0">' + esc(timeStr) + '</span>'
                  + '<span class="ea-tag" style="flex-shrink:0">巡航</span>'
                  + '<span style="color:#27272a">' + esc(it.msg || '') + '</span></div>';
              }).join('')
              : '<div style="padding:18px;text-align:center;color:#a1a1aa;font-size:12px">暂无动态记录</div>')
            + '</div>'
          : '')
        + '</div></div>';

      return '<section id="eaOverviewDash" class="ea-zen-wrap">'
        + metricsHtml
        + heroCardHtml
        + cmdAndPulseHtml
        + '</section>';
    }

    function renderLaunchTab(d) {
      var curStage = (ui.launchSub === 'published' || ui.tab === 'race') ? 'published' : 'pending';
      var pendingAllCnt = (d.queue || []).filter(function (q) {
        return q && q.publishStatus !== 'published' && q.publishStatus !== 'pending_claim' && (q.contentType === 'note' || Boolean(q.noteId));
      }).length;
      var publishedAllCnt = (d.raceMetrics || []).filter(function (r) {
        return r && r.status !== '已下架' && r.contentType !== 'video' && !r.videoId && (r.contentType === 'note' || Boolean(r.noteId) || Boolean(r.douyinNoteId) || Boolean(r.xhsNoteId));
      }).length;
      var stageSwitchHtml = '<div class="ea-seg" id="eaLaunchStageSeg">'
        + '<button type="button" class="ea-seg-btn sm ' + (curStage === 'pending' ? 'active' : '') + '" data-launch-stage="pending">待发布 <span class="ea-mono" style="opacity:.7">' + pendingAllCnt + '</span></button>'
        + '<button type="button" class="ea-seg-btn sm ' + (curStage === 'published' ? 'active' : '') + '" data-launch-stage="published">已发布 <span class="ea-mono" style="opacity:.7">' + publishedAllCnt + '</span></button>'
        + '</div>';
      if (curStage === 'published') {
        return renderRaceTab(d, stageSwitchHtml);
      }
      // 实况图文RSI：发布台仅展示图文产物（隐藏旧商品卡与短视频产物）
      var isQueueNote = function (q) {
        if (!q) return false;
        if (q.contentType === 'video' || q.videoId) return false;
        return q.contentType === 'note' || Boolean(q.noteId);
      };
      var hasQueueLive = function (q) {
        var ln = q && q.noteId ? getNote(q.noteId) : null;
        return Boolean(ln && Array.isArray(ln.liveMedia) && ln.liveMedia.some(function (m) { return m && m.video; }));
      };
      var curLaunchType = (ui.launchType === 'live' || ui.launchType === 'note') ? ui.launchType : 'all';
      var isStaticFilterView = curLaunchType === 'note';
      var filterByType = function (q) {
        if (curLaunchType === 'live') return hasQueueLive(q);
        // 「图片」筛选同时展示实况图文里的静态图版本，方便勾选在电脑端直接发布
        if (curLaunchType === 'note') return true;
        return true;
      };
      var pendingAll = d.queue.filter(function (q) { return q.publishStatus !== 'published' && isQueueNote(q); });
      var list = pendingAll.filter(filterByType);
      var checkedList = list.filter(function (q) { return q.checked && q.publishStatus !== 'pending_claim'; });
      var checkedCount = checkedList.length;
      var checkedLiveCount = checkedList.filter(hasQueueLive).length;
      var allChecked = list.length > 0 && checkedCount === list.length;
      var launchPaged = paginateWall(list, 'launch');

      var rows = launchPaged.pageItems.length
        ? '<div class="ea-case-wall ea-sc-wall">'
          + launchPaged.pageItems.map(function (q) {
            var linkedNote = getNote(q.noteId);
            var openAttr = 'data-open-note="' + esc(q.noteId) + '" data-from="launch" data-note-mode="' + (isStaticFilterView ? 'image' : 'live') + '"';
            var coverVid = '';
            if (linkedNote && Array.isArray(linkedNote.liveMedia)) {
              var firstLm = linkedNote.liveMedia.find(function (m) { return m && m.video; });
              if (firstLm) coverVid = firstLm.video;
            }
            var staticCoverImg = (linkedNote && Array.isArray(linkedNote.images) && linkedNote.images[0]) || q.image || '001.jpg';
            var showCoverVid = Boolean(coverVid && !isStaticFilterView);
            var isVideoNote = Boolean(linkedNote && (linkedNote.paradigm === '主图视频笔记' || (!linkedNote.hasLivePhoto && coverVid)));
            var isLiveNote = Boolean(coverVid && !isVideoNote);
            var typeLabel = isVideoNote ? '视频' : (isLiveNote ? '实况' : '图文');
            var noteKindLabel = (linkedNote && linkedNote.noteType === 'organic') ? '非挂车' : '挂车';

            var hoverSecondary = '';
            if (q.publishStatus === 'pending_claim') {
              hoverSecondary = '<span class="ea-case-pill detail">待认领</span>';
            } else if (q.publishStatus === 'queued' || q.publishStatus === 'publishing') {
              hoverSecondary = '<button type="button" class="ea-case-pill rep" data-cancel-queue="' + esc(q.id) + '">取消</button>';
            } else if (q.publishStatus === 'waiting_auth') {
              hoverSecondary = '<button type="button" class="ea-case-pill rep" data-resume-queue="' + esc(q.id) + '">继续</button>';
            } else if (q.publishStatus === 'failed') {
              hoverSecondary = '<button type="button" class="ea-case-pill rep" data-retry-queue="' + esc(q.id) + '">重试</button>';
            } else {
              hoverSecondary = '<button type="button" class="ea-case-pill rep" data-open-note-qr="' + esc(q.noteId) + '">发布码</button>';
            }

            var abnormalBadge = '';
            if (q.publishStatus === 'pending_claim') abnormalBadge = '<span class="ea-case-live-badge" style="left:auto;right:10px;top:auto;bottom:10px;background:rgba(5,150,105,.88)">待认领</span>';
            else if (q.publishStatus === 'publishing') abnormalBadge = '<span class="ea-case-live-badge" style="left:auto;right:10px;top:auto;bottom:10px;background:rgba(37,99,235,.88)">发布中</span>';
            else if (q.publishStatus === 'waiting_auth') abnormalBadge = '<span class="ea-case-live-badge" style="left:auto;right:10px;top:auto;bottom:10px;background:rgba(180,83,9,.88)">待验证</span>';
            else if (q.publishStatus === 'failed') abnormalBadge = '<span class="ea-case-live-badge" style="left:auto;right:10px;top:auto;bottom:10px;background:rgba(220,38,38,.88)" title="' + esc(q.publishError || '失败') + '">失败</span>';
            else if (!q.qcPassed) abnormalBadge = '<span class="ea-case-live-badge" style="left:auto;right:10px;top:auto;bottom:10px;background:rgba(220,38,38,.88)" title="' + esc(q.qcError || '校验未通过') + '">未过检</span>';
            else if (isVideoNote) abnormalBadge = '<span class="ea-case-live-badge" style="left:auto;right:10px;top:auto;bottom:10px;background:rgba(24,24,27,.76)">视频</span>';

            return '<div class="ea-case-card" ' + openAttr + ' style="' + (q.checked ? 'outline:2px solid #18181b;outline-offset:1px' : '') + '">'
              + '<div class="ea-case-cover">'
              + (showCoverVid
                ? '<video src="' + esc(videoUrl(coverVid)) + '" ' + (staticCoverImg ? ('poster="' + esc(mediaUrl(staticCoverImg)) + '"') : '') + ' muted loop playsinline autoplay></video>'
                : '<img src="' + esc(mediaUrl(staticCoverImg)) + '" alt="" />')
              + abnormalBadge
              + (q.publishStatus === 'pending_claim' ? '' : '<button type="button" class="ea-media-chk' + (q.checked ? ' checked' : '') + '" data-chk-queue-btn="' + esc(q.id) + '">' + (q.checked ? '✓' : '') + '</button>')
              + (q.publishStatus !== 'publishing' ? '<button type="button" class="ea-case-del" data-del-queue="' + esc(q.id) + '" title="删除">' + ICONS.x + '</button>' : '')
              + '<div class="ea-case-hover">'
              + '<button type="button" class="ea-case-pill detail" ' + openAttr + '>详情</button>'
              + hoverSecondary
              + '</div>'
              + '</div>'
              + '<div class="ea-case-foot">'
              + '<div class="ea-case-title" title="' + esc(q.title || '') + '">' + esc(q.title || '未命名图文') + '</div>'
              + '</div>'
              + '</div>';
          }).join('')
          + '</div>'
        : '<div class="ea-card"><div class="ea-empty" style="display:flex;flex-direction:column;align-items:center;gap:10px"><span>暂无待发布实况图文，可在知识库选素材或案例直接造 Live</span><button type="button" class="ea-btn primary xs" data-goto-tab="assets">去知识库</button></div></div>';

      var launchSubNavs = getUiCfg(d).subNavs.launch;
      return '<section style="display:flex;flex-direction:column;gap:16px">'
        + '<div class="ea-toolbar">'
        + '<div class="ea-toolbar-l">'
        + stageSwitchHtml
        + '<div style="display:inline-flex;align-items:center;gap:2px">'
        + launchSubNavs.map(function (sn) {
          var isAct = curLaunchType === sn.key;
          return '<button type="button" class="ea-case-filter-tab ' + (isAct ? 'active' : '') + '" data-launch-type="' + esc(sn.key) + '">' + esc(sn.label) + '</button>';
        }).join('')
        + '</div>'
        + (pendingAll.length > 0
          ? '<label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;color:#71717a;cursor:pointer;margin-left:4px">'
            + '<input id="eaSelectAllChk" type="checkbox" class="ea-chk" ' + (allChecked ? 'checked' : '') + ' /><span>全选</span></label>'
          : '')
        + '</div>'
        + '<div class="ea-toolbar-r">'
        + (pendingAll.length > 0
          ? '<button type="button" id="eaBatchReassembleBtn" class="ea-btn" ' + (ui.batchReassembleState ? 'disabled' : '') + ' title="' + esc(checkedCount > 0 ? ('按最新提示词批量重组装已勾选的 ' + checkedCount + ' 篇待发笔记') : ('按最新提示词批量重组装全部 ' + pendingAll.length + ' 篇待发笔记')) + '">'
            + (ui.batchReassembleState
              ? (ICONS.loader + '<span>重组装 ' + ui.batchReassembleState.done + '/' + ui.batchReassembleState.total + '</span>')
              : '重组装')
            + '</button>'
          : '')
        + (checkedLiveCount > 0 && !isStaticFilterView
          ? '<button type="button" id="eaBatchImportPhotosBtn" class="ea-btn" ' + (ui.nePhotosImporting ? 'disabled' : '') + ' title="导入照片 App">'
            + (ui.nePhotosImporting ? (ICONS.loader + '<span>入库中</span>') : ('入相册 ' + checkedLiveCount))
            + '</button>'
          : '')
        + '<button type="button" id="eaBatchPublishBtn" class="ea-btn primary">' + ICONS.send + '<span>发布 (' + checkedCount + ')</span></button>'
        + '</div></div>'
        + rows
        + launchPaged.pagerHtml
        + '</section>';
    }

    function renderRaceTab(d, stageSwitchHtml) {
      var gpmBase = d.gpmBaseline || { baselineGpm: 0, modeLabel: '冷启动待破零', sampleCount: 0 };
      var winnerList = Array.isArray(d.winnerRegistry) ? d.winnerRegistry : [];
      var redlines = Array.isArray(d.complianceRedlines) ? d.complianceRedlines : [];

      // 实况图文RSI：赛马榜聚焦图文数据（过滤旧商品卡/视频记录）
      var matchRaceType = function (item) {
        if (!item) return false;
        if (item.contentType === 'video' || item.videoId || item.douyinVideoId) return false;
        return item.contentType === 'note' || Boolean(item.noteId) || Boolean(item.douyinNoteId) || Boolean(item.xhsNoteId);
      };
      var noteRaceMetrics = d.raceMetrics.filter(matchRaceType);
      var cleanCount = noteRaceMetrics.filter(function (r) { return r.canDelist; }).length;
      var q = ui.raceSearch.trim().toLowerCase();

      var raceFilterLabelMap = { chase: '追变体', win: '追变体', switch: '待改图', lose: '待改图', zero: '待清理', observing: '观察中' };
      var activeRaceFilterChip = (ui.raceView === 'all' && ui.raceFilter && ui.raceFilter !== 'all')
        ? '<button type="button" class="ea-btn xs" style="background:#18181b;color:#fff;border-color:#18181b" data-race-action-filter="all" title="点击清除筛选">'
          + esc(raceFilterLabelMap[ui.raceFilter] || ui.raceFilter) + ' ×</button>'
        : '';

      var cleanRaceDisplayTitle = function (rawTitle, linkedTitle, isContent) {
        var base = String((isContent && linkedTitle) ? linkedTitle : (rawTitle || linkedTitle || '')).trim();
        if (!base) return '';
        if (!isContent) return base.replace(/\s+/g, ' ').trim();
        var text = base.split(/\r?\n/).map(function (s) { return s.trim(); }).find(Boolean) || base;
        var noHash = text.replace(/\s+#[^\s#]+[\s\S]*$/, '').trim();
        if (noHash.length >= 2) text = noHash;
        var parts = text.split(/\s+/).filter(Boolean);
        if (parts.length > 1) {
          var kept = [parts[0]];
          for (var i = 1; i < parts.length; i += 1) {
            var tok = parts[i];
            var tail = parts.slice(i).join(' ');
            var headLen = kept.join(' ').length;
            var looksBody = (tok.length >= 10 || /[，。！？：；]/.test(tok))
              && ((tail.length >= 16 && /[，。！？：；]/.test(tail)) || (headLen >= 8 && tail.length >= 24));
            if (looksBody) break;
            kept.push(tok);
          }
          text = kept.join(' ');
        }
        return text.replace(/\s+/g, ' ').trim();
      };

      var bodyHtml = '';
      if (ui.raceView === 'winners') {
        var winnerAxisLabels = { hook: '钩子', visual: '画面', structure: '文案' };
        var gpmBaseText = 'GPM 基准 ¥' + Number(gpmBase.baselineGpm || 0).toFixed(1)
          + ' · ' + (gpmBase.modeLabel || '冷启动待破零')
          + '（样本 ' + Number(gpmBase.sampleCount || 0) + ' 篇）';
        var winnerBaselineBar = '<div id="eaWinnerBaseline" style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:10px 14px;border-bottom:1px solid #f4f4f5;background:#fafafa;font-size:11.5px;color:#52525b">'
          + '<span>' + esc(gpmBaseText) + '</span>'
          + '<span style="color:#a1a1aa">赢家按 GPM ≥ 基准入榜；点改图文仅改「下一轴」一个变量</span>'
          + '</div>';
        var filteredWinners = winnerList.filter(function (w) {
          if (q && !(String(w.topic || '').toLowerCase().includes(q) || String(w.sellingPoint || '').toLowerCase().includes(q) || String(w.sceneName || '').toLowerCase().includes(q) || String(w.expressionSummary || '').toLowerCase().includes(q))) return false;
          return true;
        });
        bodyHtml = winnerBaselineBar + (filteredWinners.length
          ? filteredWinners.map(function (w) {
            var wTopic = w.topic || w.sceneName || '核心选题';
            var wNextAxis = w.nextSuggestedAxis || 'hook';
            var wNextAxisLabel = winnerAxisLabels[wNextAxis] || '钩子';
            var wSubParts = [];
            if (w.needsAttributionReview) wSubParts.push('<span style="color:#4338ca;font-weight:500">★ 连续赢家(' + w.winCount + ')</span>');
            if (!w.archived) wSubParts.push('<span style="color:#047857;font-weight:500">下一轴：' + esc(wNextAxisLabel) + '</span>');
            if (w.expressionSummary) wSubParts.push('<span>' + esc(w.expressionSummary) + '</span>');
            if (w.archived && w.archiveReason) wSubParts.push('<span style="color:#a1a1aa">' + esc(w.archiveReason) + '</span>');
            return '<div class="ea-row ea-race-row">'
              + '<div class="ea-row-main">'
              + '<div class="ea-thumb"><img src="' + esc(mediaUrl(w.bestImage || '001.jpg')) + '" alt="" /></div>'
              + '<div class="ea-row-text">'
              + '<div class="ea-row-title">' + esc(wTopic) + ' × ' + esc(w.sellingPoint) + '</div>'
              + '<div class="ea-race-sub">'
              + (w.archived
                ? '<span class="ea-tag" title="' + esc(w.archiveReason) + '">已止损</span>'
                : (w.strongWinCount > 0 ? '<span class="ea-tag ok">强赢</span>' : '<span class="ea-tag ok">赢家</span>'))
              + (wSubParts.length ? ('<span class="ea-race-sep">·</span>' + wSubParts.join('<span class="ea-race-sep">·</span>')) : '')
              + '</div></div></div>'
              + '<div class="ea-race-stats">'
              + '<div class="ea-race-stat"><span class="ea-mono ea-race-stat-val win">¥' + Number(w.maxGpm || 0).toFixed(1) + '</span><span class="ea-race-stat-lbl">最高 GPM</span></div>'
              + '<div class="ea-race-stat"><span class="ea-mono ea-race-stat-val">' + Number(w.totalOrders || 0) + '</span><span class="ea-race-stat-lbl">出单</span></div>'
              + '<div class="ea-race-stat"><span class="ea-mono ea-race-stat-val">' + w.variantAlive + '/' + (w.maxVariants || 5) + '</span><span class="ea-race-stat-lbl">变体</span></div>'
              + '</div>'
              + '<div class="ea-row-actions">'
              + (!w.archived
                ? '<button type="button" class="ea-btn primary xs" data-chase-winner="' + esc(w.bestRaceId) + '" data-next-axis="' + esc(wNextAxis) + '" title="' + esc('追赢家单变量变体：下一轴 ' + wNextAxisLabel) + '">改图文</button>'
                : '')
              + '</div></div>';
          }).join('')
          : '<div class="ea-empty">暂无赢家记录（出单且 GPM ≥ 账号基准后自动入榜，输家自然淘汰不建黑名单）</div>');
      } else if (ui.raceView === 'redlines') {
        var factors = Array.isArray(d.promptFactors) ? d.promptFactors : [];
        var scopeLblMap = { copy: '文案', live_gen: '生图', assemble: '组装' };
        var statusLblMap = { hard: '已生效', soft: '软注入', observing: '观察中' };
        bodyHtml = '<div style="padding:16px 20px;display:flex;flex-direction:column;gap:14px">'
          + '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">'
          + '<input id="eaRedlinePhraseInput" type="text" class="ea-input" style="width:220px" maxlength="40" placeholder="输入平台违规处罚表达（永久禁用）" />'
          + '<input id="eaRedlineReasonInput" type="text" class="ea-input" style="flex:1;min-width:180px" maxlength="80" placeholder="处罚原因（可选，如：功效承诺/极限词）" />'
          + '<button type="button" id="eaAddRedlineBtn" class="ea-btn primary xs">添加</button>'
          + '</div>'
          + '<div style="font-size:11px;color:#71717a">仅记录被平台处罚或明确禁用的表达；录入后在生图、文案编辑与发布前均由本地 0-Token 硬锁拦截，绝不进入循环。</div>'
          + (redlines.length
            ? '<div style="display:flex;flex-direction:column;gap:8px">'
              + redlines.map(function (rl) {
                return '<div style="display:flex;align-items:center;justify-content:space-between;gap:12px;padding:8px 12px;border:1px solid #fecdd3;background:#fff1f2;border-radius:8px;font-size:12px">'
                  + '<div style="display:flex;align-items:center;gap:8px;min-width:0">'
                  + '<span class="ea-tag err">永久禁用</span>'
                  + '<strong style="color:#9f1239">' + esc(rl.phrase) + '</strong>'
                  + (rl.reason ? '<span style="color:#71717a">· ' + esc(rl.reason) + '</span>' : '')
                  + '</div>'
                  + '<button type="button" class="ea-btn ghost xs" data-del-redline="' + esc(rl.id) + '" title="移除">×</button>'
                  + '</div>';
              }).join('')
              + '</div>'
            : '<div class="ea-empty" style="padding:14px 0">暂无自定义红线词（系统内置广告法极限词已默认全局拦截）</div>')
          + '<div style="border-top:1px solid #f4f4f5;padding-top:14px;display:flex;flex-direction:column;gap:10px">'
          + '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">'
          + '<span style="font-size:12px;font-weight:600;color:#18181b">提示词进化因子 <span class="ea-mono" style="font-weight:400;color:#a1a1aa">(' + factors.length + ')</span></span>'
          + '<span style="font-size:11px;color:#71717a">由 CTR/GPM 与人工操作自动沉淀（n≥3 软注入，n≥8 硬生效；每次仅注入 Top3 正/负向）</span>'
          + '</div>'
          + '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">'
          + '<select id="eaFactorScopeSel" class="ea-input" style="width:76px;height:30px;padding:0 6px;font-size:12px"><option value="copy">文案</option><option value="live_gen">生图</option><option value="assemble">组装</option></select>'
          + '<select id="eaFactorLockSel" class="ea-input" style="width:76px;height:30px;padding:0 6px;font-size:12px"><option value="pin">正向</option><option value="ban">负向</option></select>'
          + '<input id="eaFactorDirectiveInput" type="text" class="ea-input" style="flex:1;min-width:200px;height:30px;font-size:12px" maxlength="48" placeholder="手工新增提示词因子（如：标题带实测二字 / 严禁写复古滤镜）" />'
          + '<button type="button" id="eaAddFactorBtn" class="ea-btn primary xs" style="height:30px">添加</button>'
          + '</div>'
          + (factors.length
            ? '<div style="display:flex;flex-direction:column;gap:6px">'
              + factors.slice(0, 24).map(function (f) {
                var isPos = f.locked === 'pin' || (f.locked !== 'ban' && f.polarity === 'positive');
                var stTxt = f.locked === 'pin' ? '已锁定' : (f.locked === 'ban' ? '已禁用' : (statusLblMap[f.status] || '观察中'));
                var metricBits = ['样本 ' + Number(f.trials || 0).toFixed(1), '置信 ' + Math.round(Number(f.confidence || 0) * 100) + '%'];
                if (Number(f.avgCtr || 0) > 0) metricBits.push('CTR ' + Number(f.avgCtr).toFixed(1) + '%');
                if (Number(f.avgCes || 0) > 0) metricBits.push('CES ' + Math.round(Number(f.avgCes)));
                if (Number(f.avgGpm || 0) > 0) metricBits.push('GPM ¥' + Number(f.avgGpm).toFixed(0));
                return '<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:7px 10px;border:1px solid ' + (isPos ? '#d1fae5' : '#fee2e2') + ';background:' + (isPos ? '#f0fdf4' : '#fef2f2') + ';border-radius:8px;font-size:12px">'
                  + '<div style="display:flex;flex-direction:column;gap:2px;min-width:0;flex:1">'
                  + '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">'
                  + '<span class="ea-tag ' + (isPos ? 'ok' : 'err') + '">' + (isPos ? '正向' : '负向') + ' · ' + esc(stTxt) + '</span>'
                  + '<span class="ea-tag sub">' + esc(scopeLblMap[f.scope] || '文案') + '</span>'
                  + '<strong style="color:#18181b">' + esc(f.directive || f.label) + '</strong>'
                  + '</div>'
                  + '<div class="ea-mono" style="font-size:11px;color:#71717a">' + esc(metricBits.join(' · ')) + (f.lastReason ? (' · ' + esc(f.lastReason)) : '') + '</div>'
                  + '</div>'
                  + '<div style="display:flex;align-items:center;gap:4px;flex-shrink:0">'
                  + '<button type="button" class="ea-btn ghost xs" data-lock-factor="' + esc(f.id) + '" data-lock-mode="' + (f.locked === 'pin' ? 'none' : 'pin') + '" title="锁定为正向必用">' + (f.locked === 'pin' ? '解锁' : '锁定') + '</button>'
                  + '<button type="button" class="ea-btn ghost xs" data-lock-factor="' + esc(f.id) + '" data-lock-mode="' + (f.locked === 'ban' ? 'none' : 'ban') + '" title="禁用为负向避坑">' + (f.locked === 'ban' ? '解禁' : '禁用') + '</button>'
                  + '<button type="button" class="ea-btn ghost xs" data-del-factor="' + esc(f.id) + '" title="删除因子">×</button>'
                  + '</div></div>';
              }).join('')
              + '</div>'
            : '<div class="ea-empty" style="padding:14px 0">暂无沉淀因子（同步 CTR/GPM 数据或使用移出/重组装/入相册后自动积累）</div>')
          + '</div>'
          + '</div>';
      } else {
        var list = d.raceMetrics.filter(function (r) {
          if (!matchRaceType(r)) return false;
          if (q && !(String(r.title).toLowerCase().includes(q) || String(r.sellingPoint || '').toLowerCase().includes(q) || String(r.sceneName || '').toLowerCase().includes(q) || String(r.douyinProductId || '').toLowerCase().includes(q) || String(r.douyinNoteId || '').toLowerCase().includes(q) || String(r.douyinVideoId || '').toLowerCase().includes(q))) return false;
          var gvObj = r.gpmVerdict || {};
          var gv = gvObj.verdict || '';
          var linkedRow = r.attributionStatus !== 'unlinked' && r.attributionStatus !== 'orphan';
          var dataReady = gvObj.dataAvailable !== false;
          if (ui.raceFilter === 'chase' || ui.raceFilter === 'win') {
            return linkedRow && dataReady && r.status !== '已下架' && !r.winnerArchived && (gvObj.action === 'chase_variant' || gv === 'win' || gv === 'strong_win' || r.orders > 0);
          }
          if (ui.raceFilter === 'switch' || ui.raceFilter === 'lose') {
            return linkedRow && dataReady && r.status !== '已下架' && !r.winnerArchived && (gvObj.action === 'switch_combo' || gv === 'lose');
          }
          if (ui.raceFilter === 'observing') return gv === 'observing';
          if (ui.raceFilter === 'zero') return r.status !== '已下架' && r.canDelist;
          return true;
        }).sort(function (a, b) { return Number(b.gpm || 0) - Number(a.gpm || 0) || b.orders - a.orders || b.exposure - a.exposure; });

        bodyHtml = list.length
          ? list.map(function (r) {
            var isVideo = r.contentType === 'video' || Boolean(r.videoId) || Boolean(r.douyinVideoId);
            var isNote = !isVideo && (r.contentType === 'note' || Boolean(r.noteId) || Boolean(r.douyinNoteId) || Boolean(r.xhsNoteId));
            var isContent = isVideo || isNote;
            var linkedTarget = isVideo
              ? getVideo(r.videoId, r.douyinVideoId)
              : (isNote
                ? getNote(r.noteId, r.douyinNoteId || r.xhsNoteId)
                : findProfileForRecord(r.baseProfileId, r.douyinProductId));
            var attribution = r.attributionStatus || (linkedTarget ? 'linked' : 'unlinked');
            var isUnlinked = attribution === 'unlinked';
            var isOrphan = attribution === 'orphan';
            var displayTitle = cleanRaceDisplayTitle(r.title, linkedTarget && linkedTarget.title, isContent) || '未命名作品';
            var openAttr = isVideo
              ? ('data-open-video="' + esc(r.videoId || '') + '" data-open-dy-vid="' + esc(r.douyinVideoId || '') + '" data-from="race"')
              : (isNote
                ? ('data-open-note="' + esc(r.noteId || '') + '" data-open-dy-note="' + esc(r.douyinNoteId || r.xhsNoteId || '') + '" data-from="race"')
                : ('data-open-profile="' + esc(r.baseProfileId || '') + '" data-open-dy-id="' + esc(r.douyinProductId || '') + '"' + (r.imageSetId ? ' data-open-set="' + esc(r.imageSetId) + '"' : '') + ' data-from="race"'));

            var gv = r.gpmVerdict || { verdict: 'observing', label: '待观察', tone: '', action: 'wait', reason: '' };
            var isWinnerRow = gv.verdict === 'win' || gv.verdict === 'strong_win';
            var isChaseRow = isWinnerRow || gv.action === 'chase_variant';
            var isSwitchRow = gv.verdict === 'lose' || gv.action === 'switch_combo';

            // 降噪状态指示：仅强信号（赢/输/已下架）用轻量胶囊，常规观察期用极简状态圆点+弱字
            var statusHtml = '';
            if (r.status === '已下架') {
              statusHtml = '<span class="ea-tag">' + (isContent ? '已清理' : '已下架') + '</span>';
            } else if (isUnlinked) {
              statusHtml = '<span style="display:inline-flex;align-items:center;gap:4px;color:#a1a1aa" title="' + esc(gv.reason || '账号存量笔记尚未关联本地图文/商品') + '"><span class="ea-race-dot" style="background:#d4d4d8"></span>待关联</span>';
            } else if (isOrphan) {
              statusHtml = '<span style="display:inline-flex;align-items:center;gap:4px;color:#b45309" title="' + esc(gv.reason || '关联商品档案已删除或已下架') + '"><span class="ea-race-dot" style="background:#f59e0b"></span>待绑定</span>';
            } else if (gv.verdict === 'sync_pending') {
              statusHtml = '<span style="display:inline-flex;align-items:center;gap:4px;color:#71717a" title="' + esc(gv.reason || '尚未同步到有效指标') + '"><span class="ea-race-dot" style="background:#a1a1aa"></span>待同步</span>';
            } else if (isWinnerRow) {
              statusHtml = '<span class="ea-tag ok" title="' + esc(gv.reason || '') + '">' + esc(gv.label || '赢') + '</span>';
            } else if (gv.verdict === 'lose') {
              statusHtml = '<span class="ea-tag warn" title="' + esc(gv.reason || '') + '">' + esc(gv.label || '输') + '</span>';
            } else if (gv.trafficSignal === 'has_traffic') {
              statusHtml = '<span style="display:inline-flex;align-items:center;gap:4px;color:#047857" title="' + esc(gv.trafficHint || gv.reason || '') + '"><span class="ea-race-dot" style="background:#10b981"></span>有流量</span>';
            } else {
              statusHtml = '<span style="display:inline-flex;align-items:center;gap:4px;color:#a1a1aa" title="' + esc(gv.trafficHint || gv.reason || '') + '"><span class="ea-race-dot" style="background:#d4d4d8"></span>' + esc(gv.trafficLabel || '观察中') + '</span>';
            }

            var actionableRow = !isUnlinked && !isOrphan && gv.dataAvailable !== false;
            var canRepublishRace = !isContent || !isOrphan;
            var raceProofImg = r.status === '已下架' ? (r.delistProofImage || r.proofImage || '') : (r.proofImage || '');

            // 极简行内单主动作：聚焦实况图文 RSI（改图文 / 清理 / 重发）
            var primaryActionBtn = '';
            if (r.status === '已下架') {
              primaryActionBtn = canRepublishRace ? '<button type="button" class="ea-btn xs" data-republish-race="' + esc(r.id) + '">重发</button>' : '';
            } else if (r.canSingleDelist) {
              primaryActionBtn = '<button type="button" class="ea-btn danger xs" data-delist-race="' + esc(r.id) + '">清理</button>';
            } else if (actionableRow && linkedTarget && linkedTarget.id) {
              primaryActionBtn = '<button type="button" class="ea-btn ' + (isChaseRow ? 'primary ' : '') + 'xs" data-replicate-note="' + esc(linkedTarget.id) + '" title="基于当前实况图文进入复刻窗口改图/改背景/改文案">改图文</button>';
            } else if (actionableRow && isChaseRow && !r.winnerArchived) {
              primaryActionBtn = '<button type="button" class="ea-btn primary xs" data-chase-winner="' + esc(r.id) + '" data-next-axis="' + esc(r.winnerNextAxis || 'hook') + '">改图文</button>';
            } else if (raceProofImg) {
              primaryActionBtn = '<button type="button" class="ea-btn ghost xs" data-preview-img="' + esc(raceProofImg) + '" data-preview-label="操作凭证 · ' + esc(displayTitle) + '">凭证</button>';
            }

            var actions = primaryActionBtn
              + '<button type="button" class="ea-btn ghost xs ea-race-del" data-del-race="' + esc(r.id) + '" title="删除记录">' + ICONS.x + '</button>';

            var carrierLabel = isVideo ? '视频' : (isNote ? '图文' : (r.imageSetName || r.cardType || '商品卡'));
            var comboTopic = r.topic || r.sceneName || '';
            var comboTitleTip = comboTopic + (r.sellingPoint ? (' × ' + r.sellingPoint) : '');
            var metaParts = [
              statusHtml,
              '<span>' + esc(carrierLabel) + '</span>',
            ];
            if (r.sellingPoint) {
              metaParts.push('<span title="' + esc(comboTitleTip) + '">' + esc(String(r.sellingPoint).slice(0, 12)) + '</span>');
            }
            if (r.variantAxisLabel) {
              metaParts.push('<span style="color:#4338ca">变体·' + esc(r.variantAxisLabel) + '</span>');
            }
            if (isUnlinked) {
              metaParts.push('<span style="color:#b45309">未关联</span>');
            } else if (isOrphan) {
              metaParts.push('<span style="color:#b45309">档案已删</span>');
            }
            var cesScoreVal = Math.round(Number(r.likes || 0) * 1 + Number(r.saves || 0) * 1 + Number(r.comments || 0) * 4 + Number(r.shares || 0) * 4);
            if (cesScoreVal > 0) {
              metaParts.push('<span class="ea-mono" style="color:#059669" title="小红书 CES 互动分 = 赞×1 + 藏×1 + 评×4 + 转×4">CES ' + cesScoreVal + '</span>');
            }
            metaParts.push('<span class="ea-mono" style="color:#a1a1aa">T+' + Number(r.daysOnline || 0) + '</span>');

            var expNum = Number(r.exposure || 0);
            var browseNum = Number(r.browse || 0);
            var ctrRawNum = Number(r.ctr || 0);
            var ctrNum = ctrRawNum > 0
              ? (ctrRawNum <= 1 ? Math.round(ctrRawNum * 10000) / 100 : ctrRawNum)
              : (expNum > 0 && browseNum > 0 ? Math.min(100, Math.round((browseNum / expNum) * 10000) / 100) : 0);
            var proxyView = !isVideo && expNum <= 0 && browseNum > 0;
            var statReachNum = proxyView ? browseNum : expNum;
            var gmvNum = Number(r.gmv || 0);
            var gpmNum = Number(r.gpm || 0);
            var expText = statReachNum.toLocaleString();
            var ctrText = ctrNum > 0 ? (ctrNum.toFixed(1) + '%') : '—';
            var ctrTitle = ctrRawNum > 0 ? '封面点击率（CTR）' : (ctrNum > 0 ? '封面点击率（按 观看 ÷ 曝光 计算）' : '暂无封面点击率（需同步曝光/点击率）');
            var gmvText = gmvNum > 0 ? ('¥' + (gmvNum >= 100 ? Math.round(gmvNum) : gmvNum.toFixed(1))) : '—';
            var gpmText = gpmNum > 0 ? ('¥' + gpmNum.toFixed(1)) : '—';
            var isProxyGpm = Boolean(gv.reachIsProxy) || proxyView;
            var gpmProxyTitle = isProxyGpm ? '按有效触达（千帆观看 browse 代理，非曝光）计算 GPM' : '';

            return '<div class="ea-row ea-race-row">'
              + '<button type="button" class="ea-row-btn" ' + openAttr + '>'
              + '<div class="ea-thumb"><img src="' + esc(mediaUrl(r.image)) + '" alt="" /></div>'
              + '<div class="ea-row-text">'
              + '<div class="ea-row-title" title="' + esc(displayTitle) + '">' + esc(displayTitle) + '</div>'
              + '<div class="ea-race-sub">' + metaParts.join('<span class="ea-race-sep">·</span>') + '</div>'
              + '</div>'
              + '<div class="ea-race-stats">'
              + '<div class="ea-race-stat"><span class="ea-mono ea-race-stat-val' + (statReachNum > 0 ? '' : ' muted') + '"' + (proxyView ? ' title="代理指标：千帆 browse_num（观看），非曝光"' : '') + '>' + expText + '</span><span class="ea-race-stat-lbl">' + (isVideo ? '播放' : (proxyView ? '观看*' : '曝光')) + '</span></div>'
              + '<div class="ea-race-stat"><span class="ea-mono ea-race-stat-val' + (ctrNum >= 10 ? ' win' : (ctrNum > 0 ? '' : ' muted')) + '" title="' + esc(ctrTitle) + '">' + ctrText + '</span><span class="ea-race-stat-lbl" title="' + esc(ctrTitle) + '">CTR</span></div>'
              + '<div class="ea-race-stat"><span class="ea-mono ea-race-stat-val' + (gmvNum > 0 ? '' : ' muted') + '">' + gmvText + '</span><span class="ea-race-stat-lbl">成交</span></div>'
              + '<div class="ea-race-stat"><span class="ea-mono ea-race-stat-val' + (isWinnerRow ? ' win' : (gpmNum > 0 ? '' : ' muted')) + '"' + (gpmProxyTitle ? ' title="' + esc(gpmProxyTitle) + '"' : '') + '>' + gpmText + '</span><span class="ea-race-stat-lbl"' + (gpmProxyTitle ? ' title="' + esc(gpmProxyTitle) + '"' : '') + '>GPM' + (isProxyGpm ? '*' : '') + '</span></div>'
              + '</div>'
              + '</button>'
              + '<div class="ea-race-actions">' + actions + '</div>'
              + '</div>';
          }).join('')
          : '<div class="ea-empty">暂无匹配的投放流水</div>';
      }

      var raceSubNavs = getUiCfg(d).subNavs.race;
      return '<section style="display:flex;flex-direction:column;gap:14px">'
        + '<div class="ea-toolbar">'
        + '<div class="ea-toolbar-l">'
        + (stageSwitchHtml || '')
        + '<div class="ea-seg">'
        + raceSubNavs.map(function (sn) {
          var isAct = ui.raceView === sn.key;
          var extraCnt = sn.key === 'winners' ? (' (' + winnerList.length + ')') : (sn.key === 'redlines' ? (' (' + redlines.length + ')') : '');
          return '<button type="button" class="ea-seg-btn sm ' + (isAct ? 'active' : '') + '" data-race-view="' + esc(sn.key) + '">' + esc(sn.label) + extraCnt + '</button>';
        }).join('')
        + '</div>'
        + activeRaceFilterChip
        + (ui.raceView !== 'redlines'
          ? '<input id="eaRaceSearch" type="text" class="ea-input" style="width:180px" placeholder="搜索图文标题 / 卖点..." value="' + esc(ui.raceSearch) + '" />'
          : '')
        + '</div>'
        + '<div class="ea-toolbar-r">'
        + '<button type="button" id="eaRsiEvolveBtn" class="ea-btn primary" ' + (ui.rsiEvolving ? 'disabled' : '') + ' title="基于爆款自动进化">'
        + (ui.rsiEvolving ? (ICONS.loader + '<span>进化中</span>') : (ICONS.sparkles + '<span>进化</span>'))
        + '</button>'
        + '<button type="button" id="eaSyncMetricsBtn" class="ea-btn">' + ICONS.refresh + '<span>同步</span></button>'
        + '<button type="button" id="eaCleanZeroBtn" class="ea-btn danger">清理 (' + cleanCount + ')</button>'
        + '</div></div>'
        + '<div class="ea-card">' + bodyHtml + '</div>'
        + '</section>';
    }

    function renderAssetsTab(d) {
      var viralCases = Array.isArray(d.viralRefs) ? d.viralRefs : [];
      var mediaAssetsList = Array.isArray(d.mediaAssets) ? d.mediaAssets : [];
      var curSub = ui.assetsSubTab || 'products';
      if (curSub === 'scenes') curSub = 'cases';
      if (curSub === 'model' || curSub === 'platform') curSub = 'system';
      var isMediaTab = curSub === 'media';
      var isCasesTab = curSub === 'cases';
      var isSystemTab = curSub === 'system';
      var cfgNavItems = [
        { key: 'products', label: '产品', count: d.baseProfiles.length },
        { key: 'cases', label: '案例', count: viralCases.length },
        { key: 'media', label: '素材', count: mediaAssetsList.length },
        { key: 'system', label: '系统', count: null },
      ];
      var subSegHtml = '<div class="ea-seg">'
        + cfgNavItems.map(function (sn) {
          var isAct = sn.key === curSub || (sn.key === 'products' && !isMediaTab && !isCasesTab && !isSystemTab);
          return '<button type="button" class="ea-seg-btn ' + (isAct ? 'active' : '') + '" data-assets-sub="' + esc(sn.key) + '">'
            + esc(sn.label)
            + (sn.count !== null ? (' <span class="ea-mono" style="opacity:.7">' + sn.count + '</span>') : '')
            + '</button>';
        }).join('')
        + '</div>';

      if (isSystemTab) {
        return renderInlineConfigSection(d, 'system', subSegHtml);
      }

      if (isMediaTab) {
        var mTypeF = ui.mediaTypeFilter || 'all';
        var mRsiF = ui.mediaRsiFilter || 'all';
        var mQ = String(ui.mediaSearch || '').trim().toLowerCase();
        var filteredMedia = mediaAssetsList.filter(function (it) {
          if (!it) return false;
          if (mTypeF !== 'all' && it.mediaType !== mTypeF) return false;
          if (mRsiF !== 'all' && (it.rsiStatus || 'new') !== mRsiF) return false;
          if (mQ) {
            var profLinked = it.baseProfileId ? getProfile(it.baseProfileId) : null;
            var blob = [
              it.title || '',
              it.image || '',
              it.video || '',
              (it.tags || []).join(' '),
              profLinked ? (profLinked.shortTitle || profLinked.title || '') : '',
            ].join(' ').toLowerCase();
            if (!blob.includes(mQ)) return false;
          }
          return true;
        });
        var selMap = ui.mediaSelectedIds || {};
        var mediaPaged = paginateWall(filteredMedia, 'media');
        var selectedMediaItems = mediaAssetsList.filter(function (it) { return Boolean(selMap[it.id]); });
        var allSelectedIds = selectedMediaItems.map(function (it) { return it.id; });
        var selectedVideoCount = selectedMediaItems.filter(function (it) { return Boolean(it.video); }).length;
        var allVisibleChecked = mediaPaged.pageItems.length > 0 && mediaPaged.pageItems.every(function (it) { return Boolean(selMap[it.id]); });
        var inferredPid = ui.mediaAssembleProfileId
          || (selectedMediaItems.find(function (x) { return x.baseProfileId; }) || {}).baseProfileId
          || ((d.baseProfiles || [])[0] && d.baseProfiles[0].id)
          || '';

        var assembleBarHtml = allSelectedIds.length > 0
          ? '<div id="eaMediaAssembleBar" class="ea-float-dock">'
            + '<span style="font-size:12px;font-weight:600;color:#fff;padding-right:2px">已选 ' + allSelectedIds.length + '</span>'
            + '<button type="button" id="eaMediaAssembleNoteBtn" class="ea-dock-btn primary" ' + (ui.mediaAssembling ? 'disabled' : '') + ' title="AI 爆款文案组装本品实况图文">组图文</button>'
            + '<button type="button" id="eaMediaImportPhotosBtn" class="ea-dock-btn" ' + (ui.mediaPhotosImporting ? 'disabled' : '') + ' title="导入照片 App">'
            + (ui.mediaPhotosImporting ? '入库中' : '入相册')
            + '</button>'
            + '<button type="button" id="eaMediaBatchDelBtn" class="ea-dock-btn danger" title="删除已选素材">删除</button>'
            + '<div class="ea-dock-more-wrap">'
            + '<button type="button" id="eaMediaDockMoreBtn" class="ea-dock-btn" style="padding:6px 10px" title="更多操作（切换产品 / 拼视频 / 装主图 / 导出）">···</button>'
            + (ui.mediaDockMoreOpen
              ? '<div class="ea-dock-pop">'
                + ((d.baseProfiles || []).length > 0
                  ? '<div style="font-size:10.5px;color:#a1a1aa">关联目标产品</div>'
                    + '<select id="eaMediaAssembleProfileSel" class="ea-dock-sel">'
                    + (d.baseProfiles || []).map(function (bp) {
                      return '<option value="' + esc(bp.id) + '" ' + (bp.id === inferredPid ? 'selected' : '') + '>' + esc((bp.shortTitle || bp.title || bp.id).slice(0, 14)) + '</option>';
                    }).join('')
                    + '</select>'
                  : '')
                + '<div class="ea-dock-pop-row">'
                + '<button type="button" id="eaMediaStitchVideoBtn" class="ea-dock-btn" ' + (ui.mediaAssembling || selectedVideoCount < 2 ? 'disabled' : '') + ' title="0积分拼视频">拼视频</button>'
                + '<button type="button" id="eaMediaApplyProductBtn" class="ea-dock-btn" ' + (ui.mediaAssembling || !inferredPid ? 'disabled' : '') + ' title="装入产品主图">装主图</button>'
                + '<button type="button" id="eaMediaExportBtn" class="ea-dock-btn" ' + (ui.mediaExporting ? 'disabled' : '') + '>' + (ui.mediaExporting ? '导出中' : '导出') + '</button>'
                + '</div>'
                + '</div>'
              : '')
            + '</div>'
            + '<button type="button" id="eaMediaClearSelBtn" class="ea-dock-btn" style="padding:5px 8px;background:transparent" title="取消选择">✕</button>'
            + '</div>'
          : '';

        var mediaWallHtml = mediaPaged.pageItems.length
          ? '<div class="ea-case-wall ea-sc-wall">'
            + mediaPaged.pageItems.map(function (it) {
              var isSel = Boolean(selMap[it.id]);
              var isLive = it.mediaType === 'live';
              var isVid = it.mediaType === 'video';
              var winnerCornerHtml = it.rsiStatus === 'winner'
                ? '<span class="ea-winner-pill">★ 赢家' + (it.totalOrders > 0 ? ' ' + it.totalOrders + '单' : '') + '</span>'
                : (it.rsiStatus === 'eliminated'
                  ? '<span class="ea-case-live-badge" style="top:auto;bottom:10px;background:rgba(190,18,60,.82)">淘汰</span>'
                  : '');
              return '<div class="ea-case-card" data-open-media="' + esc(it.id) + '" style="' + (isSel ? 'outline:2px solid #18181b;outline-offset:1px' : '') + '">'
                + '<div class="ea-case-cover">'
                + ((isLive || isVid) && it.video
                  ? '<video src="' + esc(videoUrl(it.video)) + '" ' + (it.image ? ('poster="' + esc(mediaUrl(it.image)) + '"') : '') + ' muted loop playsinline autoplay></video>'
                  : '<img src="' + esc(mediaUrl(it.image || '001.jpg')) + '" alt="" />')
                + winnerCornerHtml
                + '<button type="button" class="ea-media-chk' + (isSel ? ' checked' : '') + '" data-media-toggle-sel="' + esc(it.id) + '">' + (isSel ? '✓' : '') + '</button>'
                + '<button type="button" class="ea-case-del" data-del-media="' + esc(it.id) + '" title="删除">' + ICONS.x + '</button>'
                + '<div class="ea-case-hover">'
                + '<button type="button" class="ea-case-pill detail" data-open-media="' + esc(it.id) + '">详情</button>'
                + '<button type="button" class="ea-case-pill rep" data-replicate-media="' + esc(it.id) + '">造Live</button>'
                + '</div>'
                + '</div>'
                + '<div class="ea-case-foot">'
                + '<div class="ea-case-title" title="' + esc(it.title || '') + '">' + esc(it.title || it.video || it.image) + '</div>'
                + '</div>'
                + '</div>';
            }).join('')
            + '</div>'
          : '<div class="ea-card"><div class="ea-empty">暂无匹配的素材</div></div>';

        return '<section style="display:flex;flex-direction:column;gap:16px' + (allSelectedIds.length > 0 ? ';padding-bottom:78px' : '') + '">'
          + '<div class="ea-toolbar">'
          + '<div class="ea-toolbar-l" style="flex:1;min-width:0">'
          + subSegHtml
          + '<div style="display:inline-flex;align-items:center;gap:2px">'
          + '<button type="button" class="ea-case-filter-tab ' + (mTypeF === 'all' && mRsiF === 'all' ? 'active' : '') + '" data-media-filter="all">全部</button>'
          + '<button type="button" class="ea-case-filter-tab ' + (mTypeF === 'live' ? 'active' : '') + '" data-media-filter="live">实况</button>'
          + '<button type="button" class="ea-case-filter-tab ' + (mRsiF === 'winner' ? 'active' : '') + '" data-media-rsi-filter="' + (mRsiF === 'winner' ? 'all' : 'winner') + '">赢家</button>'
          + '</div>'
          + (ui.mediaSearchOpen || ui.mediaSearch
            ? '<input id="eaMediaSearchInput" type="text" class="ea-input" style="width:150px;height:30px;font-size:12px" placeholder="搜索素材…" value="' + esc(ui.mediaSearch || '') + '" />'
            : '<button type="button" id="eaMediaSearchToggleBtn" class="ea-btn ghost xs" title="搜索素材">搜索</button>')
          + '</div>'
          + '<div class="ea-toolbar-r">'
          + (mediaPaged.pageItems.length > 0
            ? '<button type="button" id="eaMediaSelectAllBtn" class="ea-btn ghost xs">' + (allVisibleChecked ? '取消全选' : '全选') + '</button>'
            : '')
          + '<button type="button" id="eaMediaImportBtn" class="ea-btn" ' + (ui.mediaImporting ? 'disabled' : '') + ' title="导入本地图片、视频或 Apple 实况图素材">'
          + (ui.mediaImporting ? (ICONS.loader + '<span>导入中</span>') : (ICONS.upload + '<span>导入</span>'))
          + '</button>'
          + '</div>'
          + '</div>'
          + '<input id="eaMediaImportInput" type="file" accept="image/*,video/*,.heic,.heif,.zip,.pvt.zip" multiple style="display:none" />'
          + mediaWallHtml
          + mediaPaged.pagerHtml
          + assembleBarHtml
          + '</section>';
      }

      if (isCasesTab) {
        var mediaF = ui.caseMediaFilter || 'all';
        var filteredCases = viralCases.filter(function (vr) {
          if (!vr) return false;
          var isLive = Boolean(vr.hasLivePhoto || (Array.isArray(vr.liveMedia) && vr.liveMedia.some(function (m) { return m && (m.isLive || m.video); })));
          if (mediaF === 'live' && !isLive) return false;
          if (mediaF === 'image' && isLive) return false;
          return true;
        });
        var authAlertHtml = ui.caseAuthAlert
          ? '<div class="ea-wiz-fallback" style="margin:0">'
            + '<div style="min-width:0;flex:1">'
            + '<div style="font-weight:600">' + esc((ui.caseAuthAlert.platform === 'douyin' ? '抖音' : '小红书') + '未登录或登录超时') + '</div>'
            + '<div style="font-size:11px;opacity:.88;margin-top:2px">' + esc(ui.caseAuthAlert.message || '请在 Ego Lite 浏览器完成登录后重试') + '</div>'
            + '</div>'
            + '<button type="button" id="eaRetryImportCaseBtn" class="ea-btn primary xs">重试</button>'
            + '<button type="button" id="eaDismissCaseAuthBtn" class="ea-btn ghost xs">' + ICONS.x + '</button>'
            + '</div>'
          : '';

        var casePaged = paginateWall(filteredCases, 'cases');
        var caseWallHtml = casePaged.pageItems.length
          ? '<div class="ea-case-wall ea-sc-wall">'
            + casePaged.pageItems.map(function (vr) {
              var imgs = Array.isArray(vr.images) && vr.images.length ? vr.images : (vr.imageUrl ? [vr.imageUrl] : []);
              var liveArr = Array.isArray(vr.liveMedia) ? vr.liveMedia : [];
              var firstLive = liveArr.find(function (m) { return m && m.video; }) || null;
              var isLive = Boolean(vr.hasLivePhoto || firstLive || liveArr.some(function (m) { return m && m.isLive; }));
              var cover = (liveArr[0] && liveArr[0].image) || imgs[0] || '001.jpg';
              var srcUrlLow = String(vr.sourceUrl || '').toLowerCase();
              var platKey = vr.platform === 'douyin' || /douyin\.com/i.test(srcUrlLow)
                ? 'douyin'
                : (vr.platform === 'xiaohongshu' || /xiaohongshu\.com|xhslink\.com/i.test(srcUrlLow) ? 'xiaohongshu' : '');
              var platLogoHtml = platKey === 'douyin'
                ? '<span title="抖音案例" style="display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;border-radius:4px;background:#111111;flex-shrink:0">'
                  + '<svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true">'
                  + '<path d="M16.6 5.8A4.3 4.3 0 0 1 15.2 3h-2.8v11.1a2.4 2.4 0 1 1-1.7-2.3V8.9a5.2 5.2 0 1 0 4.5 5.2V8.6a7 7 0 0 0 4 1.3V7.2a4.2 4.2 0 0 1-2.6-1.4z" fill="#25f4ee" transform="translate(-0.7,-0.6)"/>'
                  + '<path d="M16.6 5.8A4.3 4.3 0 0 1 15.2 3h-2.8v11.1a2.4 2.4 0 1 1-1.7-2.3V8.9a5.2 5.2 0 1 0 4.5 5.2V8.6a7 7 0 0 0 4 1.3V7.2a4.2 4.2 0 0 1-2.6-1.4z" fill="#fe2c55" transform="translate(0.7,0.6)"/>'
                  + '<path d="M16.6 5.8A4.3 4.3 0 0 1 15.2 3h-2.8v11.1a2.4 2.4 0 1 1-1.7-2.3V8.9a5.2 5.2 0 1 0 4.5 5.2V8.6a7 7 0 0 0 4 1.3V7.2a4.2 4.2 0 0 1-2.6-1.4z" fill="#ffffff"/>'
                  + '</svg></span>'
                : (platKey === 'xiaohongshu'
                  ? '<span title="小红书案例" style="display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;border-radius:4px;background:#ff2442;flex-shrink:0">'
                    + '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true">'
                    + '<text x="12" y="16.5" text-anchor="middle" fill="#ffffff" font-size="13" font-weight="800" font-family="-apple-system,BlinkMacSystemFont,PingFang SC,sans-serif">红</text>'
                    + '</svg></span>'
                  : '');
              var platLabel = platKey === 'douyin' ? '抖音图文' : (platKey === 'xiaohongshu' ? '小红书图文' : '图文案例');
              var typeChip = isLive ? '实况图文' : platLabel;
              return '<div class="ea-case-card" data-open-case="' + esc(vr.id) + '">'
                + '<div class="ea-case-cover">'
                + (firstLive && firstLive.video
                  ? '<video src="' + esc(videoUrl(firstLive.video)) + '" poster="' + esc(mediaUrl(cover)) + '" muted loop playsinline autoplay></video>'
                  : '<img src="' + esc(mediaUrl(cover)) + '" alt="" />')
                + (isLive ? '<span class="ea-case-live-badge">◌ LIVE</span>' : '')
                + '<button type="button" class="ea-case-del" data-del-case="' + esc(vr.id) + '" title="删除案例">' + ICONS.x + '</button>'
                + '<div class="ea-case-hover">'
                + '<button type="button" class="ea-case-pill detail" data-open-case="' + esc(vr.id) + '">详情</button>'
                + '<button type="button" class="ea-case-pill rep" data-replicate-case="' + esc(vr.id) + '">造Live</button>'
                + '</div>'
                + '</div>'
                + '<div class="ea-case-foot">'
                + '<div class="ea-case-chip-row">'
                + platLogoHtml
                + (vr.patrolStatus === 'candidate' ? '<span class="ea-case-chip" style="color:#2563eb;border-color:#bfdbfe;background:#eff6ff">待选</span>' : '')
                + '<span class="ea-case-chip">' + esc(typeChip) + '</span>'
                + (imgs.length > 1 ? '<span class="ea-case-chip">' + imgs.length + '图</span>' : '')
                + (vr.stats && vr.stats.likes ? '<span class="ea-case-chip">赞 ' + esc(vr.stats.likes) + '</span>' : '')
                + '</div>'
                + '<div class="ea-case-title" title="' + esc(vr.title || '') + '">' + esc(vr.title || '未命名案例') + '</div>'
                + '</div>'
                + '</div>';
            }).join('')
            + '</div>'
          : '<div class="ea-card"><div class="ea-empty">暂无图文案例 — 在上方粘贴' + (hasPlatform('douyin') ? '抖音或小红书' : '小红书') + '图文分享口令/链接，点「添加」即可经 Ego Lite 抓取</div></div>';

        return '<section style="display:flex;flex-direction:column;gap:16px">'
          + '<div class="ea-toolbar">'
          + '<div class="ea-toolbar-l" style="flex:1;min-width:0">'
          + subSegHtml
          + '<div style="display:inline-flex;align-items:center;gap:4px">'
          + '<button type="button" class="ea-case-filter-tab ' + (mediaF === 'all' ? 'active' : '') + '" data-case-media="all">全部</button>'
          + '<button type="button" class="ea-case-filter-tab ' + (mediaF === 'image' ? 'active' : '') + '" data-case-media="image">图片</button>'
          + '<button type="button" class="ea-case-filter-tab ' + (mediaF === 'live' ? 'active' : '') + '" data-case-media="live">实况图</button>'
          + '</div>'
          + '<input id="eaCaseUrlInput" type="text" class="ea-input" style="flex:1;min-width:200px;max-width:420px" placeholder="粘贴' + (hasPlatform('douyin') ? '抖音或小红书' : '小红书') + '图文分享口令 / 链接…" value="' + esc(ui.caseImportInput || '') + '" ' + (ui.caseImporting ? 'disabled' : '') + ' />'
          + '</div>'
          + '<div class="ea-toolbar-r">'
          + '<button type="button" id="eaPatrolCasesBtn" class="ea-btn" ' + (ui.casePatrolling ? 'disabled' : '') + ' title="自动巡检小红书案例">'
          + (ui.casePatrolling ? (ICONS.loader + '<span>巡检中</span>') : (ICONS.sparkles + '<span>巡检</span>'))
          + '</button>'
          + '<button type="button" id="eaImportCaseBtn" class="ea-btn primary" ' + (ui.caseImporting ? 'disabled' : '') + ' title="经 Ego Lite 抓取对标图文或实况案例">'
          + (ui.caseImporting ? (ICONS.loader + '<span>抓取中</span>') : (ICONS.plus + '<span>添加</span>'))
          + '</button>'
          + '</div>'
          + '</div>'
          + authAlertHtml
          + caseWallHtml
          + casePaged.pagerHtml
          + '</section>';
      }

      var q = ui.prodSearch.trim().toLowerCase();
      var list = d.baseProfiles.filter(function (p) {
        if (q && !(String(p.title).toLowerCase().includes(q) || String(p.shortTitle).toLowerCase().includes(q) || String(p.code).toLowerCase().includes(q) || String(p.douyinProductId || '').toLowerCase().includes(q))) return false;
        return true;
      });

      var prodPaged = paginateWall(list, 'products');
      var rows = prodPaged.pageItems.length
        ? '<div class="ea-case-wall ea-sc-wall">'
          + prodPaged.pageItems.map(function (p) {
            var img = (p.mainImages && p.mainImages[0]) || '001.jpg';
            var imgCnt = Array.isArray(p.mainImages) ? p.mainImages.length : 0;
            var prices = (p.specs || []).map(function (s) { return Number(s.price) || 0; }).filter(Boolean);
            var minP = prices.length ? Math.min.apply(null, prices) : Number(p.minPrice || 0);
            var priceChip = minP > 0 ? ('¥' + minP.toFixed(1)) : '';
            var pubText = p.publishStatus === 'published' ? '已上架' : (p.publishStatus === 'delisted' ? '已下架' : '未上架');
            return '<div class="ea-case-card" data-open-profile="' + esc(p.id) + '" data-from="assets">'
              + '<div class="ea-case-cover">'
              + '<img src="' + esc(mediaUrl(img)) + '" alt="" />'
              + (p.mainVideo ? '<span class="ea-case-live-badge">▶ 视频</span>' : '')
              + '<button type="button" class="ea-case-del" data-del-profile="' + esc(p.id) + '" title="删除档案">' + ICONS.x + '</button>'
              + '<div class="ea-case-hover">'
              + '<button type="button" class="ea-case-pill detail" data-open-profile="' + esc(p.id) + '" data-from="assets">详情</button>'
              + '<button type="button" class="ea-case-pill rep" data-replicate-profile="' + esc(p.id) + '">造Live</button>'
              + '</div>'
              + '</div>'
              + '<div class="ea-case-foot">'
              + '<div class="ea-case-chip-row">'
              + (p.isTemplate ? '<span class="ea-case-chip" style="background:#eef2ff;color:#4338ca;border-color:#c7d2fe">模版</span>' : '')
              + platformBadgeHtml(p.platform, '商品')
              + '<span class="ea-case-chip">' + esc(pubText) + '</span>'
              + (priceChip ? '<span class="ea-case-chip">' + esc(priceChip) + '</span>' : '')
              + (imgCnt > 1 ? '<span class="ea-case-chip">' + imgCnt + '图</span>' : '')
              + '</div>'
              + '<div class="ea-case-title" title="' + esc(p.title || p.shortTitle || '') + '">' + esc(p.title || p.shortTitle || p.code) + '</div>'
              + '</div>'
              + '</div>';
          }).join('')
          + '</div>'
        : '<div class="ea-card"><div class="ea-empty">暂无匹配的商品档案</div></div>';

      return '<section style="display:flex;flex-direction:column;gap:16px">'
        + '<div class="ea-toolbar">'
        + '<div class="ea-toolbar-l">'
        + subSegHtml
        + '<input id="eaProdSearch" type="text" class="ea-input" style="width:220px" placeholder="搜索产品编码 / 商品标题..." value="' + esc(ui.prodSearch) + '" />'
        + '</div>'
        + '<div class="ea-toolbar-r">'
        + '<button type="button" id="eaSyncShopProductsBtn" class="ea-btn" title="从' + esc(channelText('或')) + '店铺同步商品档案">' + ICONS.refresh + '<span>同步</span></button>'
        + '<button type="button" id="eaAddProfileBtn" class="ea-btn primary" title="上传本地实拍图新建产品档案">' + ICONS.plus + '<span>新增</span></button>'
        + '</div>'
        + '</div>'
        + rows
        + prodPaged.pagerHtml
        + '</section>';
    }

    function renderProductDetail() {
      var p = ui.peDraft;
      if (!p) return '';
      var resolved = resolveDraftSetMedia(p);
      var imageSets = resolved.sets;
      var baseSet = resolved.baseSet;
      var activeSet = resolved.activeSet;
      var baseName = (baseSet && baseSet.name) || '套图1';
      var mainImgs = resolved.mainImages;
      var detailImgs = resolved.detailImages;
      // SKU 默认优先展示主图中的「裸壳图」，若未标注裸壳图则回退到首图
      var defaultSkuImg = (function () {
        var metaMap = (p && p.imageMeta && typeof p.imageMeta === 'object') ? p.imageMeta : {};
        for (var mi = 0; mi < mainImgs.length; mi += 1) {
          var f = mainImgs[mi];
          var m = metaMap[f] || {};
          var desc = [m.role || '', Array.isArray(m.tags) ? m.tags.join(' ') : '', String(f || '')].join(' ');
          if (/裸壳|单壳|空壳|裸机壳|白底/i.test(desc)) return f;
        }
        return mainImgs[0] || '001.jpg';
      }());
      var effVideo = resolved.mainVideo;
      var effVideoCover = resolved.mainVideoCover;
      var specs = p.specs || [];
      var selSkuIdx = Math.min(ui.peSkuIdx, Math.max(0, specs.length - 1));
      var selSpec = specs[selSkuIdx];
      var heroIdx = Math.min(ui.peHeroIdx, Math.max(0, mainImgs.length - 1));
      var heroSrc = '';
      var heroBadge = '';
      var isVideoPreview = ui.pePreviewSource === 'video' && Boolean(effVideo);
      if (isVideoPreview) {
        heroBadge = resolved.inheritVideo ? ('主图视频 · 沿用' + baseName) : '主图视频';
      } else if (ui.pePreviewSource === 'sku' && selSpec) {
        heroSrc = selSpec.previewImg || defaultSkuImg;
        heroBadge = 'SKU · ' + selSpec.color;
      } else {
        heroSrc = mainImgs[heroIdx] || '';
        if (resolved.inheritMain) heroBadge = '沿用' + baseName;
      }
      var displayPrice = selSpec ? Number(selSpec.price || 0) : Number(p.minPrice || 15);
      var totalStock = specs.reduce(function (s, sp) { return s + (Number(sp.stock) || 0); }, 0);
      var attrMap = {};
      (p.attributes || []).forEach(function (a) { attrMap[a.name] = a.value; });
      var flashCls = ui.peHighlightAttrs ? ' ea-flash' : '';

      // Unique SKU colors for the 规格图 section (per-color inheritance from baseSet)
      var uniqueSpecColors = [];
      var seenColors = {};
      specs.forEach(function (sp, idx) {
        var col = String(sp.color || '').trim() || ('规格' + (idx + 1));
        if (!seenColors[col]) {
          seenColors[col] = true;
          var ownImg = String((activeSet && activeSet.specImages && activeSet.specImages[col]) || '').trim();
          var baseImg = String((baseSet && baseSet.specImages && baseSet.specImages[col]) || '').trim();
          var effImg = resolved.isBase ? ownImg : (ownImg || baseImg);
          var isInherited = !resolved.isBase && !ownImg && Boolean(baseImg);
          uniqueSpecColors.push({ color: col, img: effImg, ownImg: ownImg, inherited: isInherited });
        }
      });
      var configuredSpecCount = uniqueSpecColors.filter(function (c) { return Boolean(c.img); }).length;
      var ownSpecCount = uniqueSpecColors.filter(function (c) { return Boolean(c.ownImg); }).length;

      function renderSetPillsHtml(barScope) {
        // 仅启用小红书单平台且商品只有 1 套底图时，隐藏多套图切换/新建栏，减少心智负担（底层 imageSets 保持兼容）
        if (!hasPlatform('douyin') && imageSets.length <= 1) return '';
        return '<div class="ea-set-bar">'
          + imageSets.map(function (s) {
            var isAct = activeSet && s.id === activeSet.id;
            var isRenaming = ui.peRenamingSetId === s.id && barScope === (ui.peSetPanelOpen ? 'panel' : 'hero');
            if (isRenaming) {
              return '<span class="ea-set-pill active">'
                + '<input id="eaRenameSetInput" type="text" class="ea-set-rename-input" maxlength="24" data-rename-set-id="' + esc(s.id) + '" value="' + esc(s.name) + '" />'
                + '</span>';
            }
            return '<div class="ea-set-pill ' + (isAct ? 'active' : '') + '" data-switch-set="' + esc(s.id) + '" role="button" tabindex="0">'
              + '<span>' + esc(s.name) + '</span>'
              + (isAct
                ? '<button type="button" class="ea-set-pill-act" data-start-rename-set="' + esc(s.id) + '" title="重命名套图">' + ICONS.edit + '</button>'
                  + (imageSets.length > 1
                    ? '<button type="button" class="ea-set-pill-act del" data-del-set="' + esc(s.id) + '" title="删除套图">' + ICONS.trash + '</button>'
                    : '')
                : '')
              + '</div>';
          }).join('')
          + '<button type="button" class="ea-set-add" data-add-set="1">' + ICONS.plus + '<span>套图</span></button>'
          + '</div>';
      }

      var setPanelHtml = ui.peSetPanelOpen
        ? '<div class="ea-set-panel">'
          + '<div class="ea-set-panel-hd">'
          + '<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">'
          + '<span style="font-size:13px;font-weight:600;color:#18181b">维护套图</span>'
          + (!resolved.isBase
            ? '<span style="font-size:11px;color:#71717a">未单独上传项默认沿用「' + esc(baseName) + '」</span>'
            : '')
          + '</div>'
          + '<button type="button" class="ea-btn xs" data-toggle-set-panel="1">收起</button>'
          + '</div>'
          + renderSetPillsHtml('panel')

          // 1. 商品主图
          + '<div class="ea-set-sec">'
          + '<div class="ea-set-sec-hd">'
          + '<span>商品主图 <span style="font-weight:400;color:#a1a1aa">(' + mainImgs.length + ' 张'
            + (resolved.inheritMain ? ' · 沿用' + esc(baseName) : (!resolved.isBase ? ' · 本套独立' : ''))
            + '，点图看原图 · 点替换改图 · 拖拽调序)</span></span>'
          + (!resolved.isBase && !resolved.inheritMain && baseSet && baseSet.mainImages.length > 0
            ? '<button type="button" class="ea-btn ghost xs" style="color:#71717a;padding:2px 6px" data-restore-set-field="main">恢复</button>'
            : '')
          + '</div>'
          + '<div class="ea-set-grid">'
          + mainImgs.map(function (img, i) {
            return '<div class="ea-set-tile" draggable="true" data-drag-kind="main" data-drag-idx="' + i + '" data-preview-group="main" data-preview-idx="' + i + '" style="cursor:zoom-in" title="点击查看第 ' + (i + 1) + ' 张主图原图，拖拽可调顺序">'
              + '<img src="' + esc(mediaUrl(img)) + '" alt="" draggable="false" class="' + (resolved.inheritMain ? 'ea-inh-img' : '') + '" />'
              + (resolved.inheritMain ? '<span class="ea-inh-badge">沿用</span>' : '')
              + '<span class="ea-rep-bar" data-replace-main-img="' + i + '" title="点击替换为本地图片">替换</span>'
              + '<button type="button" class="ea-mini-del" data-del-main-img="' + i + '" title="' + (resolved.inheritMain ? '从本套移除此张（保留其余）' : '移除主图') + '">×</button>'
              + '</div>';
          }).join('')
          + '<button type="button" class="ea-set-slot" data-trigger-upload="main">' + ICONS.imagePlus + '<span>传主图</span></button>'
          + '</div></div>'

          // 2. 主图视频
          + '<div class="ea-set-sec">'
          + '<div class="ea-set-sec-hd">'
          + '<span>主图视频 <span style="font-weight:400;color:#a1a1aa">('
            + (resolved.inheritVideo
              ? '沿用' + esc(baseName)
              : resolved.videoDisabled
                ? '本套不使用视频'
                : effVideo ? (!resolved.isBase ? '本套独立' : '已导入') : '暂无')
            + ')</span></span>'
          + (!resolved.isBase && baseSet && baseSet.mainVideo && (resolved.videoDisabled || activeSet.mainVideo)
            ? '<button type="button" class="ea-btn ghost xs" style="color:#71717a;padding:2px 6px" data-restore-set-field="video">恢复</button>'
            : '')
          + '</div>'
          + '<div class="ea-set-grid">'
          + (effVideo
            ? '<div class="ea-set-tile" style="background:#18181b;cursor:pointer" data-pe-video="1" title="在主图区预览视频">'
              + (effVideoCover || mainImgs[0]
                ? '<img src="' + esc(mediaUrl(effVideoCover || mainImgs[0])) + '" alt="" style="opacity:' + (resolved.inheritVideo ? '.58' : '.78') + '" />'
                : '')
              + (resolved.inheritVideo ? '<span class="ea-inh-badge">沿用</span>' : '')
              + '<span style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:#fff;pointer-events:none">' + ICONS.play + '</span>'
              + '<span style="position:absolute;left:3px;bottom:3px;padding:0 4px;border-radius:3px;background:rgba(0,0,0,.72);color:#fff;font-size:9px;line-height:14px;pointer-events:none">视频</span>'
              + '<button type="button" class="ea-mini-del" data-del-main-video="1" title="' + (resolved.inheritVideo ? '本套不使用视频' : '移除主图视频') + '">×</button>'
              + '</div>'
            : '')
          + '<button type="button" class="ea-set-slot" data-trigger-upload="video">' + ICONS.play + '<span>' + (effVideo ? '换视频' : '传视频') + '</span></button>'
          + '</div></div>'

          // 3. 规格图
          + '<div class="ea-set-sec">'
          + '<div class="ea-set-sec-hd">'
          + '<span>规格图 <span style="font-weight:400;color:#a1a1aa">(' + configuredSpecCount + '/' + uniqueSpecColors.length + ' 款'
            + (!resolved.isBase ? (ownSpecCount > 0 ? ' · 本套改 ' + ownSpecCount + ' 款，其余沿用' : ' · 沿用' + esc(baseName)) : '')
            + ')</span></span>'
          + (!resolved.isBase && ownSpecCount > 0
            ? '<button type="button" class="ea-btn ghost xs" style="color:#71717a;padding:2px 6px" data-restore-set-field="spec">恢复</button>'
            : '')
          + '</div>'
          + '<div class="ea-set-grid">'
          + (uniqueSpecColors.length
            ? uniqueSpecColors.map(function (item) {
              return '<div class="ea-set-spec-card">'
                + (item.img
                  ? '<div class="ea-set-spec-box" style="cursor:zoom-in" data-preview-img="' + esc(item.img) + '" data-preview-label="规格图 · ' + esc(item.color) + '" title="点击查看「' + esc(item.color) + '」规格原图">'
                    + '<img src="' + esc(mediaUrl(item.img)) + '" alt="" class="' + (item.inherited ? 'ea-inh-img' : '') + '" />'
                    + (item.inherited ? '<span class="ea-inh-badge">沿用</span>' : '')
                    + '<span class="ea-rep-bar" data-set-upload-spec="' + esc(item.color) + '" title="点击替换「' + esc(item.color) + '」规格图">替换</span>'
                    + (!item.inherited
                      ? '<button type="button" class="ea-mini-del" data-set-clear-spec="' + esc(item.color) + '" title="' + (!resolved.isBase ? '恢复沿用' : '清除此规格图') + '">×</button>'
                      : '')
                    + '</div>'
                  : '<div class="ea-set-spec-box" data-set-upload-spec="' + esc(item.color) + '" title="点击上传「' + esc(item.color) + '」规格图">'
                    + ICONS.imagePlus + '<span>传图</span></div>')
                + '<div class="ea-set-spec-name" title="' + esc(item.color) + '">' + esc(item.color) + '</div>'
                + '</div>';
            }).join('')
            : '<span style="font-size:11px;color:#a1a1aa">暂无规格，请在下方右侧添加规格</span>')
          + '</div></div>'

          // 4. 商品详情图（默认实时同步当前套图主图）
          + '<div class="ea-set-sec">'
          + '<div class="ea-set-sec-hd">'
          + '<span>商品详情图 <span style="font-weight:400;color:#a1a1aa">(' + detailImgs.length + ' 张'
            + (resolved.inheritDetail ? ' · 自动同步当前套图主图' : ' · 本套独立定制')
            + '，点图看原图 · 点替换改图 · 拖拽调序)</span></span>'
          + (!resolved.inheritDetail && mainImgs.length > 0
            ? '<button type="button" class="ea-btn ghost xs" style="color:#71717a;padding:2px 6px" data-restore-set-field="detail">恢复</button>'
            : '')
          + '</div>'
          + '<div class="ea-set-grid">'
          + detailImgs.map(function (img, i) {
            return '<div class="ea-set-tile" draggable="true" data-drag-kind="detail" data-drag-idx="' + i + '" data-preview-group="detail" data-preview-idx="' + i + '" style="cursor:zoom-in" title="点击查看第 ' + (i + 1) + ' 张详情原图，拖拽可调顺序">'
              + '<img src="' + esc(mediaUrl(img)) + '" alt="" draggable="false" class="' + (resolved.inheritDetail ? 'ea-inh-img' : '') + '" />'
              + (resolved.inheritDetail
                ? '<span class="ea-inh-badge">同步</span>'
                : '<span class="ea-det-lbl" style="top:2px;left:2px;right:auto;font-size:9px;padding:0 4px">详情' + (i + 1) + '</span>')
              + '<span class="ea-rep-bar" data-replace-det-img="' + i + '" title="点击替换第 ' + (i + 1) + ' 张详情图">替换</span>'
              + '<button type="button" class="ea-mini-del" data-del-det-img="' + i + '" title="移除详情图">×</button>'
              + '</div>';
          }).join('')
          + '<button type="button" class="ea-set-slot" data-trigger-upload="detail">' + ICONS.imagePlus + '<span>传详情图</span></button>'
          + '</div></div>'
          + '</div>'
        : '';

      var metaMainText = '主图 ' + mainImgs.length + (resolved.inheritMain ? '(沿用)' : '');
      var metaVidText = '视频 ' + (resolved.inheritVideo ? '沿用' : resolved.videoDisabled ? '关' : effVideo ? '有' : '无');
      var metaSpecText = '规格图 ' + configuredSpecCount + '/' + uniqueSpecColors.length;
      var metaDetText = '详情图 ' + detailImgs.length + (resolved.inheritDetail ? '(同步主图)' : '');

      return '<section style="display:flex;flex-direction:column;gap:20px">'
        + '<div class="ea-pdp-top">'
        + '<div style="display:flex;align-items:center;gap:10px">'
        + '<button type="button" id="eaBackFromPdp" class="ea-btn">' + ICONS.arrowLeft + '<span>返回</span></button>'
        + '<span style="font-size:12px;font-weight:600">商品详情</span>'
        + '<span class="ea-tag sub">' + imageSets.length + ' 套图</span>'
        + (p.publishStatus === 'published'
          ? '<span class="ea-tag ok">已发布' + (p.douyinProductId ? ' · ID ' + esc(p.douyinProductId) : '') + '</span>'
          : p.publishStatus === 'delisted'
            ? '<span class="ea-tag">已下架' + (p.douyinProductId ? ' · ID ' + esc(p.douyinProductId) : '') + '</span>'
            : '<span class="ea-tag">未发布</span>')
        + '</div>'
        + '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px">'
        + '<button type="button" id="eaToggleTemplateBtn" class="ea-btn" style="' + (p.isTemplate ? 'border-color:#c7d2fe;background:#eef2ff;color:#4338ca' : '') + '" title="' + (p.isTemplate ? '已设为默认模版（点击取消）' : '设为新增商品默认模版') + '">' + (p.isTemplate ? '已模版' : '设模版') + '</button>'
        + '<button type="button" class="ea-btn" data-replicate-profile="' + esc(p.id) + '" title="基于当前产品打开实况图文复刻窗口">' + ICONS.sparkles + '<span>复刻</span></button>'
        + '<button type="button" id="eaListProductBtn" class="ea-btn" data-list-profile="' + esc(p.id) + '" title="将当前商品上架到' + esc(channelText('或')) + '店铺">' + ICONS.send + '<span>上架</span></button>'
        + '<button type="button" id="eaSavePdpBtn" class="ea-btn primary">保存</button>'
        + '</div></div>'
        + '<input id="eaPeMainImgInput" type="file" accept="image/*" multiple style="display:none" />'
        + '<input id="eaPeMainVideoInput" type="file" accept="video/mp4,video/webm,video/quicktime,.mp4,.mov,.webm,.m4v" style="display:none" />'
        + '<input id="eaPeDetailImgInput" type="file" accept="image/*" multiple style="display:none" />'
        + '<input id="eaPeSkuImgInput" type="file" accept="image/*" style="display:none" />'
        + '<input id="eaPeReplaceMediaInput" type="file" accept="image/*" style="display:none" />'
        + '<input id="eaPeSceneImgInput" type="file" accept="image/*" multiple style="display:none" />'
        + setPanelHtml

        + '<div class="ea-pdp-card">'
        + '<div>'
        + renderSetPillsHtml('hero')
        + '<div class="ea-set-meta">'
        + '<span>' + metaMainText + ' · ' + metaVidText + ' · ' + metaSpecText + ' · ' + metaDetText + '</span>'
        + '<button type="button" class="ea-btn ghost xs" style="color:#2563eb;padding:2px 6px" data-toggle-set-panel="1">' + (ui.peSetPanelOpen ? '收起' : '套图') + '</button>'
        + '</div>'
        + '<div class="ea-hero-box">'
        + (isVideoPreview
          ? '<video src="' + esc(videoUrl(effVideo)) + '" '
            + (effVideoCover || mainImgs[0] ? 'poster="' + esc(mediaUrl(effVideoCover || mainImgs[0])) + '" ' : '')
            + 'controls playsinline preload="metadata" style="width:100%;height:100%;object-fit:contain;background:#09090b"></video>'
          : heroSrc
            ? '<img src="' + esc(mediaUrl(heroSrc)) + '" alt="" style="cursor:zoom-in" '
              + (ui.pePreviewSource === 'sku'
                ? ('data-preview-img="' + esc(heroSrc) + '" data-preview-label="' + esc(heroBadge || '规格原图') + '"')
                : ('data-preview-group="main" data-preview-idx="' + heroIdx + '"'))
              + ' title="点击查看原图" />'
            : '<div class="ea-hero-empty">'
              + '<div style="font-size:12px;font-weight:500;color:#52525b">「' + esc(activeSet ? activeSet.name : '当前套图') + '」暂无主图</div>'
              + '<button type="button" class="ea-btn primary xs" data-trigger-upload="main">' + ICONS.upload + '<span>导入主图</span></button>'
              + '</div>')
        + (heroBadge ? '<span class="ea-hero-badge">' + esc(heroBadge) + '</span>' : '')
        + (!isVideoPreview && ui.pePreviewSource !== 'sku' && mainImgs.length > 0
          ? '<div style="position:absolute;top:10px;right:10px;z-index:2;display:flex;align-items:center;gap:6px">'
            + '<button type="button" id="eaReplaceHeroImgBtn" class="ea-btn xs" style="background:rgba(24,24,27,.78);color:#fff;border-color:rgba(255,255,255,.22);backdrop-filter:blur(4px)" title="本地上传图片替换当前第 ' + (heroIdx + 1) + ' 张主图">' + ICONS.upload + '<span>替换</span></button>'
            + '<button type="button" id="eaRegenSlotBtn" class="ea-btn xs" style="background:rgba(24,24,27,.78);color:#fff;border-color:rgba(255,255,255,.22);backdrop-filter:blur(4px)" title="仅重新生成当前这一张主图">' + ICONS.sparkles + '<span>重生成</span></button>'
            + '</div>'
          : '')
        + (!isVideoPreview && mainImgs.length > 1
          ? '<button type="button" id="eaHeroPrev" class="ea-hero-nav prev">' + ICONS.chevronLeft + '</button>'
            + '<button type="button" id="eaHeroNext" class="ea-hero-nav next">' + ICONS.chevronRight + '</button>'
          : '')
        + '</div>'
        + '<div class="ea-strip">'
        + (effVideo
          ? '<div class="ea-mini ' + (isVideoPreview ? 'active' : '') + '" data-pe-video="1" style="background:#18181b" title="预览主图视频">'
            + (effVideoCover || mainImgs[0]
              ? '<img src="' + esc(mediaUrl(effVideoCover || mainImgs[0])) + '" alt="" style="opacity:.78" />'
              : '')
            + '<span style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:#fff;pointer-events:none">' + ICONS.play + '</span>'
            + '<span style="position:absolute;left:2px;bottom:2px;padding:0 3px;border-radius:3px;background:rgba(0,0,0,.68);color:#fff;font-size:9px;line-height:14px;pointer-events:none">视频</span>'
            + '<button type="button" class="ea-mini-del" data-del-main-video="1" title="' + (resolved.inheritVideo ? '本套不使用视频' : '移除主图视频') + '">×</button>'
            + '</div>'
          : '')
        + mainImgs.map(function (img, i) {
          var isAct = ui.pePreviewSource !== 'sku' && !isVideoPreview && i === heroIdx;
          var imgRole = (p.imageMeta && p.imageMeta[img] && p.imageMeta[img].role) || '';
          return '<div class="ea-mini ' + (isAct ? 'active' : '') + '" draggable="true" data-drag-kind="main" data-drag-idx="' + i + '" data-pe-hero="' + i + '" style="cursor:pointer" title="点击切换主图，拖拽可调顺序">'
            + '<img src="' + esc(mediaUrl(img)) + '" alt="" draggable="false" class="' + (resolved.inheritMain ? 'ea-inh-img' : '') + '" />'
            + (imgRole ? '<span style="position:absolute;left:2px;bottom:2px;right:2px;padding:0 2px;border-radius:3px;background:rgba(24,24,27,.74);color:#fff;font-size:9px;line-height:13px;text-align:center;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;pointer-events:none">' + esc(imgRole) + '</span>' : '')
            + '<button type="button" class="ea-mini-del" data-del-main-img="' + i + '">×</button>'
            + '</div>';
        }).join('')
        + '<button type="button" id="eaAddMainImgBtn" class="ea-add-slot">' + ICONS.imagePlus + '<span>导入</span></button>'
        + '<button type="button" id="eaAddMainVideoBtn" class="ea-add-slot" title="导入或替换主图视频">' + ICONS.play + '<span>' + (effVideo ? '换视频' : '视频') + '</span></button>'
        + '</div>'
        + (function () {
          var activeHeroFile = (!isVideoPreview && ui.pePreviewSource !== 'sku' && mainImgs[heroIdx]) ? mainImgs[heroIdx] : '';
          if (!activeHeroFile) return '';
          var curMeta = (p.imageMeta && p.imageMeta[activeHeroFile]) || { role: '', tags: [] };
          var roleOpts = ['上机背面', '音量键侧面', '相机键侧面', '底部孔位', '上机正面', '裸壳图'];
          return '<div style="margin-top:8px;padding:8px 10px;border-radius:8px;background:#fafafa;border:1px solid #f4f4f5;display:flex;flex-direction:column;gap:6px">'
            + '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">'
            + '<span style="font-size:11px;color:#71717a">图' + (heroIdx + 1) + '角色</span>'
            + roleOpts.map(function (rl) {
              var on = curMeta.role === rl;
              return '<button type="button" class="ea-seg-btn sm ' + (on ? 'active' : '') + '" style="padding:2px 7px;border:1px solid ' + (on ? '#18181b' : '#e4e4e7') + ';border-radius:5px" data-pdp-img-role="' + esc(rl) + '" data-pdp-img-file="' + esc(activeHeroFile) + '">' + esc(rl) + '</button>';
            }).join('')
            + '</div>'
            + '<input id="eaPdpImgTagsInput" type="text" class="ea-input" style="padding:4px 8px;font-size:11px" data-pdp-img-file="' + esc(activeHeroFile) + '" value="' + esc((curMeta.tags || []).join('、')) + '" placeholder="细节词（可选，如：软边、拍照键、勃艮第红 — 供选题智能配图）" />'
            + '</div>';
        }())
        + '</div>'

        + '<div style="display:flex;flex-direction:column;gap:18px;font-size:12px">'
        + '<div>'
        + '<div class="ea-ai-input-wrap">'
        + '<textarea id="eaPeTitle" rows="2" maxlength="60" class="ea-pdp-title ' + (ui.aiPolishFlash === 'product:title' ? 'ea-ai-flash' : '') + '" style="padding-right:76px">' + esc(p.title) + '</textarea>'
        + '<span class="ea-ai-input-tools ta" style="right:6px;bottom:6px">'
        + '<span id="eaPeTitleCnt" class="ea-ai-char-cnt">' + (p.title || '').length + '/60</span>'
        + '<button type="button" class="ea-ai-orb-btn" data-ai-polish-scope="product" data-ai-polish-field="title" ' + (ui.aiPolishLoading ? 'disabled' : '') + ' title="AI 重新生成商品标题（颜色+产品+适用机型+风格+材质工艺+款式）">' + (ui.aiPolishLoading === 'product:title' ? ICONS.loader : 'AI') + '</button>'
        + '</span></div>'
        + '<div style="font-size:11px;color:#a1a1aa;display:flex;gap:8px">'
        + '<span>' + esc(p.category) + '</span><span>·</span><span>点击标题、价格或库存可直接修改</span>'
        + '</div></div>'

        + '<div class="ea-price-bar">'
        + '<div style="display:flex;align-items:baseline;gap:4px;flex-wrap:wrap">'
        + '<span style="font-size:12px;font-weight:600;color:#e11d48">¥</span>'
        + '<span class="ea-mono ea-price-big">' + displayPrice.toFixed(2) + '</span>'
        + '<span style="font-size:11px;color:#a1a1aa;margin-left:4px;display:inline-flex;align-items:center;gap:2px">起 · 底价保护 ¥<input id="eaPeMinPrice" type="number" step="0.5" min="1" class="ea-inline-input ea-mono" style="width:58px;font-size:11px;color:#52525b;padding:1px 4px" value="' + esc(p.minPrice) + '" title="点击直接修改底价保护" /></span>'
        + '</div>'
        + '<span class="ea-mono" style="font-size:11px;color:#71717a">总库存 ' + totalStock.toLocaleString() + ' 件</span>'
        + '</div>'

        + (function () {
          var SPEC_LIMIT = 4;
          var uniqueColors = [];
          var seenColorMap = {};
          specs.forEach(function (sp, idx) {
            var ck = String(sp && sp.color || '').trim() || ('默认颜色#' + idx);
            if (!seenColorMap[ck]) {
              seenColorMap[ck] = true;
              uniqueColors.push({ color: sp.color || ck, previewImg: sp.previewImg || '', firstIdx: idx });
            }
          });
          var activeColor = (specs[selSkuIdx] && specs[selSkuIdx].color) || '';
          var hasMoreColors = uniqueColors.length > SPEC_LIMIT;
          var visibleColors = (hasMoreColors && !ui.peSpecsExpanded) ? uniqueColors.slice(0, SPEC_LIMIT) : uniqueColors;
          var hiddenColorCount = Math.max(0, uniqueColors.length - SPEC_LIMIT);
          var hasMoreSpecs = specs.length > SPEC_LIMIT;
          var visibleSpecs = (hasMoreSpecs && !ui.peSpecsExpanded) ? specs.slice(0, SPEC_LIMIT) : specs;
          return '<div style="display:flex;flex-direction:column;gap:8px">'
            + '<div style="display:flex;align-items:center;justify-content:space-between">'
            + '<span style="color:#71717a;font-weight:500">颜色' + (uniqueColors.length > 1 ? ' <span class="ea-mono" style="font-size:11px;font-weight:400;color:#a1a1aa">(' + uniqueColors.length + ')</span>' : '') + '</span>'
            + '<button type="button" id="eaAddSpecBtn" class="ea-btn ghost xs">+ 规格</button>'
            + '</div>'
            + '<div class="ea-sku-chips">'
            + visibleColors.map(function (item) {
              var skuSrc = item.previewImg || defaultSkuImg;
              var isAct = activeColor ? (item.color === activeColor) : (item.firstIdx === selSkuIdx);
              return '<button type="button" class="ea-sku-chip ' + (isAct ? 'active' : '') + '" data-pick-sku="' + item.firstIdx + '">'
                + '<span class="ea-sku-chip-img"><img src="' + esc(mediaUrl(skuSrc)) + '" alt="" /></span>'
                + '<span>' + esc(item.color) + '</span></button>';
            }).join('')
            + (hasMoreColors
              ? '<button type="button" class="ea-sku-chip" data-toggle-specs="1" style="color:#71717a;border-style:dashed">'
                + (ui.peSpecsExpanded ? '收起' : ('展开其余 ' + hiddenColorCount + ' 个'))
                + '</button>'
              : '')
            + '</div></div>'

            + '<div style="display:flex;flex-direction:column;gap:8px;padding-top:8px;border-top:1px solid #f4f4f5">'
            + '<div style="display:flex;align-items:center;justify-content:space-between;color:#71717a;font-weight:500">'
            + '<span>适用型号</span>'
            + '<div style="display:flex;align-items:center;gap:8px">'
            + '<span style="font-size:11px;font-weight:400;color:#a1a1aa">点击缩略图可替换 SKU 图</span>'
            + (hasMoreSpecs
              ? '<button type="button" class="ea-btn ghost xs" data-toggle-specs="1" style="color:#71717a">'
                + (ui.peSpecsExpanded ? '收起' : ('展开全部 ' + specs.length + ' 项'))
                + '</button>'
              : '')
            + '</div></div>'
            + '<div class="ea-spec-list">'
            + visibleSpecs.map(function (sp, idx) {
              var skuSrc = sp.previewImg || defaultSkuImg;
              var lowPrice = Number(sp.price) < Number(p.minPrice);
              return '<div class="ea-spec-row ' + (idx === selSkuIdx ? 'active' : '') + '">'
                + '<div style="display:flex;align-items:center;gap:10px;min-width:0;flex:1">'
                + '<div class="ea-spec-thumb" data-preview-img="' + esc(skuSrc) + '" data-preview-label="SKU 图 · ' + esc(sp.color || sp.model || '') + '" title="点击查看 SKU 原图"><img src="' + esc(mediaUrl(skuSrc)) + '" alt="" /><span class="ea-rep-bar" style="font-size:9px;padding:1px 0" data-upload-sku="' + idx + '" title="点击替换 SKU 图">换图</span></div>'
                + '<div style="display:flex;flex-wrap:wrap;gap:6px;min-width:0;flex:1">'
                + '<input type="text" class="ea-inline-input" style="width:130px;font-weight:500;color:#18181b" data-sp-idx="' + idx + '" data-sp-field="model" value="' + esc(sp.model) + '" />'
                + '<input type="text" class="ea-inline-input" style="width:140px" data-sp-idx="' + idx + '" data-sp-field="color" value="' + esc(sp.color) + '" />'
                + '</div></div>'
                + '<div style="display:flex;align-items:center;gap:8px;flex-shrink:0">'
                + '<span class="ea-mono" style="font-weight:600;color:' + (lowPrice ? '#e11d48' : '#18181b') + '">¥<input type="number" step="0.1" class="ea-inline-input ea-mono" style="width:54px;text-align:right;font-weight:600;color:' + (lowPrice ? '#e11d48' : '#18181b') + '" data-sp-idx="' + idx + '" data-sp-field="price" value="' + esc(sp.price) + '" /></span>'
                + '<span style="font-size:11px;color:#a1a1aa">库存<input type="number" class="ea-inline-input ea-mono" style="width:52px;text-align:right" data-sp-idx="' + idx + '" data-sp-field="stock" value="' + esc(sp.stock) + '" /></span>'
                + '<button type="button" class="ea-btn ghost xs" style="color:#a1a1aa" data-del-spec="' + idx + '">删除</button>'
                + '</div></div>';
            }).join('')
            + '</div></div>';
        }())
        + '</div></div>'

        + (function () {
          var activePeTab = ui.peSubTab === 'selling' ? 'selling' : 'detail';
          return '<div class="ea-card" style="border-radius:12px">'
            + '<div class="ea-subtabs">'
            + '<div style="display:flex;gap:24px">'
            + '<button type="button" class="ea-subtab ' + (activePeTab === 'detail' ? 'active' : '') + '" data-pe-tab="detail">详情</button>'
            + '<button type="button" class="ea-subtab ' + (activePeTab === 'selling' ? 'active' : '') + '" data-pe-tab="selling">标签<span class="ea-mono ea-tab-cnt">' + ((p.sellingPoints || []).length) + '</span></button>'
            + '</div>'
            + (activePeTab === 'detail'
              ? '<div style="display:flex;align-items:center;gap:8px">'
                + (!resolved.inheritDetail && mainImgs.length > 0
                  ? '<button type="button" class="ea-btn xs" data-restore-set-field="detail">恢复</button>'
                  : '')
                + '<button type="button" id="eaAutoFillAttrsBtn" class="ea-btn xs" ' + (ui.peAutoFilling ? 'disabled' : '') + '>'
                + (ui.peAutoFilling ? ICONS.loader + '<span>填写中</span>' : ICONS.sparkles + '<span>自动填</span>')
                + '</button></div>'
              : '<div style="display:flex;align-items:center;gap:8px">'
                + '<button type="button" class="ea-btn xs" data-ai-polish-scope="product" data-ai-polish-field="tags" ' + (ui.aiPolishLoading ? 'disabled' : '') + ' title="AI 重新生成分层商品标签（机型/颜色/材质工艺/风格/其他）">'
                + (ui.aiPolishLoading === 'product:tags' ? ICONS.loader + '<span>生成中</span>' : ICONS.sparkles + '<span>自动标</span>')
                + '</button></div>')
            + '</div>'
            + (activePeTab === 'selling'
              ? (function () {
                var curTags = Array.isArray(p.sellingPoints) ? p.sellingPoints : [];
                var curSet = {};
                curTags.forEach(function (t) { curSet[String(t || '').trim()] = true; });
                var tagLayers = [
                  { key: 'model', label: '机型', presets: ['苹果18promax', '苹果18pm', 'iphone18promax'] },
                  { key: 'color', label: '颜色', presets: ['勃艮第红', '酒红色', '透黑'] },
                  { key: 'craft', label: '材质工艺', presets: ['软边硬背', '软壳', '硅胶', '全包防摔', '裸机感', '肤感', '镜头加高'] },
                  { key: 'style', label: '风格', presets: ['高级感', '高颜值', '简约干净'] },
                  { key: 'other', label: '其他', presets: ['手机壳推荐', '超薄', '高透', '不发黄'] },
                ];
                return '<div style="padding:20px 24px;display:flex;flex-direction:column;gap:16px">'
                  + '<div style="display:flex;flex-direction:column;gap:8px">'
                  + '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px">'
                  + '<span style="font-size:12px;font-weight:600;color:#18181b">已选标签 <span style="font-weight:400;color:#a1a1aa">(' + curTags.length + '/12)</span></span>'
                  + '<div style="display:flex;align-items:center;gap:6px;width:280px;max-width:60%">'
                  + '<input id="eaNewSellingInput" type="text" class="ea-input" style="flex:1;height:28px;font-size:12px;padding:0 10px" maxlength="60" placeholder="自定义标签（逗号分隔）" />'
                  + '<button type="button" id="eaAddSellingBtn" class="ea-btn primary xs" style="height:28px;padding:0 10px">添加</button>'
                  + '</div></div>'
                  + '<div class="' + (ui.aiPolishFlash === 'product:tags' ? 'ea-ai-flash' : '') + '" style="display:flex;flex-wrap:wrap;gap:6px;min-height:26px;padding:4px 6px;margin:-4px -6px;border-radius:8px;border:1px solid transparent">'
                  + (curTags.length
                    ? curTags.map(function (sp, idx) {
                      var wCh = Math.min(18, Math.max(4, String(sp || '').length + 2));
                      return '<span style="display:inline-flex;align-items:center;gap:2px;height:25px;padding:0 7px 0 8px;border-radius:999px;background:#f4f4f5;border:1px solid #e4e4e7;font-size:11.5px;color:#18181b">'
                        + '<span style="color:#a1a1aa;font-size:11px">#</span>'
                        + '<input type="text" data-selling-idx="' + idx + '" maxlength="24" value="' + esc(sp) + '" style="border:0;background:transparent;outline:none;padding:0;margin:0;font-size:11.5px;color:#18181b;font-weight:500;font-family:inherit;width:' + wCh + 'ch" />'
                        + '<button type="button" data-del-selling="' + idx + '" title="删除标签" style="border:0;background:none;padding:0 1px;color:#a1a1aa;cursor:pointer;font-size:13px;line-height:1">×</button>'
                        + '</span>';
                    }).join('')
                    : '<span style="font-size:11.5px;color:#a1a1aa;line-height:25px">点击下方分层标签一键添加，或在右上角自定义输入</span>')
                  + '</div></div>'
                  + '<div style="border-top:1px solid #f4f4f5;padding-top:14px;display:flex;flex-direction:column;gap:10px">'
                  + tagLayers.map(function (layer) {
                    return '<div style="display:flex;align-items:center;gap:10px">'
                      + '<span style="width:54px;flex-shrink:0;font-size:11.5px;font-weight:500;color:#71717a">' + esc(layer.label) + '</span>'
                      + '<div style="display:flex;flex-wrap:wrap;gap:6px;flex:1">'
                      + layer.presets.map(function (preset) {
                        var on = Boolean(curSet[preset]);
                        return '<button type="button" data-toggle-layered-tag="' + esc(preset) + '" style="height:24px;padding:0 9px;border-radius:999px;border:1px solid ' + (on ? '#18181b' : '#ececef') + ';background:' + (on ? '#18181b' : '#fafafa') + ';color:' + (on ? '#fff' : '#52525b') + ';font-size:11.5px;font-weight:' + (on ? '500' : '400') + ';cursor:pointer;font-family:inherit;display:inline-flex;align-items:center;gap:2px;transition:all .1s">'
                          + '<span style="opacity:' + (on ? '.75' : '.55') + '">#</span>'
                          + '<span>' + esc(preset) + '</span></button>';
                      }).join('')
                      + '</div></div>';
                  }).join('')
                  + '</div></div>';
              }())
              : '<div style="padding:24px;display:flex;flex-direction:column;gap:20px">'
                  + '<div style="display:flex;flex-direction:column;gap:10px">'
                  + '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px">'
                  + '<span style="font-size:12px;font-weight:500;color:#18181b">商品详情图 '
                  + (resolved.inheritDetail
                    ? '<span class="ea-tag ok" style="margin-left:6px;font-weight:400">自动同步当前套图主图</span>'
                    : '<span class="ea-tag" style="margin-left:6px;font-weight:400">本套独立定制</span>')
                  + '</span>'
                  + '<span style="font-size:11px;color:#a1a1aa">点击缩略图看原图 · 点替换改图 · 拖拽调序</span>'
                  + '</div>'
                  + '<div style="display:flex;flex-wrap:wrap;gap:14px">'
                  + detailImgs.map(function (img, i) {
                    return '<div class="ea-det-img" draggable="true" data-drag-kind="detail" data-drag-idx="' + i + '" data-preview-group="detail" data-preview-idx="' + i + '" style="cursor:zoom-in" title="点击查看第 ' + (i + 1) + ' 张详情原图，拖拽可调顺序">'
                      + '<img src="' + esc(mediaUrl(img)) + '" alt="" draggable="false" class="' + (resolved.inheritDetail ? 'ea-inh-img' : '') + '" />'
                      + '<span class="ea-det-lbl">' + (resolved.inheritDetail ? '同步' : ('详情' + (i + 1))) + '</span>'
                      + '<span class="ea-rep-bar" data-replace-det-img="' + i + '" title="点击替换第 ' + (i + 1) + ' 张详情图">替换</span>'
                      + '<button type="button" class="ea-mini-del" style="top:4px;left:4px;right:auto" data-del-det-img="' + i + '" title="移除详情图">×</button></div>';
                  }).join('')
                  + '<button type="button" id="eaAddDetImgBtn" class="ea-add-slot lg">' + ICONS.imagePlus + '<span>导入</span></button>'
                  + '</div></div>'
                  + '<div style="border-top:1px solid #f4f4f5;padding-top:18px">'
                  + '<div style="font-size:12px;font-weight:500;color:#18181b;margin-bottom:10px">规格参数</div>'
                  + '<div class="ea-attr-grid">'
                  + '<div class="ea-attr-card"><label>商品分类</label><input id="eaAttrCategory" value="' + esc(p.category) + '" /></div>'
                  + '<div class="ea-attr-card"><label>型号</label><input class="' + flashCls + '" data-attr-name="型号" value="' + esc(attrMap['型号'] || '') + '" /></div>'
                  + '<div class="ea-attr-card"><label>功能</label><input class="' + flashCls + '" data-attr-name="功能" value="' + esc(attrMap['功能'] || '') + '" /></div>'
                  + '<div class="ea-attr-card"><label>工艺</label><input class="' + flashCls + '" data-attr-name="工艺" value="' + esc(attrMap['工艺'] || '') + '" /></div>'
                  + '<div class="ea-attr-card"><label>镜头防护设计</label><input class="' + flashCls + '" data-attr-name="镜头防护设计" value="' + esc(attrMap['镜头防护设计'] || '') + '" /></div>'
                  + '<div class="ea-attr-card"><label>生产厂家</label><input class="' + flashCls + '" data-attr-name="生产厂家" value="' + esc(attrMap['生产厂家'] || '') + '" /></div>'
                  + '<div class="ea-attr-card"><label>品牌</label><input id="eaAttrBrand" value="' + esc(p.brand) + '" /></div>'
                  + '<div class="ea-attr-card"><label>短标题</label><input id="eaAttrShortTitle" maxlength="24" value="' + esc(p.shortTitle) + '" /></div>'
                  + '<div class="ea-attr-card" style="grid-column:1 / -1;flex-direction:column;align-items:stretch;gap:8px;padding:10px 12px">'
                  + '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px">'
                  + '<label style="margin:0">风格 <span style="font-weight:400;color:#a1a1aa">（上架同步填写，支持多个）</span></label>'
                  + '</div>'
                  + '<div style="display:flex;flex-wrap:wrap;gap:6px">'
                  + ((Array.isArray(p.styles) && p.styles.length > 0 ? p.styles : []).map(function (st, si) {
                    return '<span style="display:inline-flex;align-items:center;gap:4px;padding:3px 9px;border-radius:999px;background:#fafafa;border:1px solid #e4e4e7;font-size:12px;color:#18181b">'
                      + '<span>' + esc(st) + '</span>'
                      + '<button type="button" data-del-style-idx="' + si + '" style="border:0;background:none;padding:0;color:#a1a1aa;cursor:pointer;font-size:13px;line-height:1" title="移除风格">×</button>'
                      + '</span>';
                  }).join('') || '<span style="font-size:11px;color:#a1a1aa">暂无风格，请在下方添加</span>')
                  + '</div>'
                  + '<div style="display:flex;align-items:center;gap:8px;max-width:440px">'
                  + '<input id="eaAddStyleInput" type="text" class="ea-input" style="flex:1;margin-left:0" maxlength="60" placeholder="添加风格，逗号分隔（如：极简风、小众、气质）" />'
                  + '<button type="button" id="eaAddStyleBtn" class="ea-btn xs">+ 添加</button>'
                  + '</div></div>'
                  + '</div></div>'
                  + '</div>')
            + '</div>';
        }())
        + '</section>';
    }


    function renderNoteDetail() {
      var n = ui.neDraft;
      if (!n) return '';
      var imgs = Array.isArray(n.images) ? n.images : [];
      var heroIdx = Math.min(ui.neHeroIdx, Math.max(0, imgs.length - 1));
      var heroSrc = imgs[heroIdx] || '';
      var noteLiveArr = Array.isArray(n.liveMedia) ? n.liveMedia : [];
      var curLiveItem = noteLiveArr[heroIdx] || noteLiveArr.find(function (m) { return m && m.image === heroSrc; }) || null;
      var hasLiveNote = Boolean(n.hasLivePhoto || noteLiveArr.some(function (m) { return m && m.video; }));
      var canPlayNoteLive = Boolean(curLiveItem && curLiveItem.video);
      var neModeNow = ui.neLiveMode === 'image' ? 'image' : 'live';
      var showNoteLiveVid = canPlayNoteLive && neModeNow === 'live';
      var linkedProf = getProfile(n.baseProfileId);
      var mountPid = String(n.douyinProductId || (linkedProf && linkedProf.douyinProductId) || '').trim();
      var mountReady = Boolean(mountPid && linkedProf && linkedProf.publishStatus !== 'delisted');
      var imgCountOk = imgs.length >= 3 && imgs.length <= 9;
      var isOrganicNote = n.noteType === 'organic';
      var hashtagsText = Array.isArray(n.hashtags) ? n.hashtags.map(function (h) { return '#' + h; }).join(' ') : '';
      var angleLabelMap = { color_compare: '配色对比', pitfall_list: '踩坑避雷', real_test: '较真实测', honest_dissuade: '坦诚劝退', poll_help: '帮选提问' };
      var angleLabel = angleLabelMap[n.contentAngle] || '';
      var activeGenTasks = ((ui.data && Array.isArray(ui.data.tasks)) ? ui.data.tasks : [])
        .filter(function (tk) {
          return tk && (tk.status === 'pending' || tk.status === 'running' || tk.status === 'waiting_auth');
        })
        .sort(function (a, b) {
          var aMine = (a.contextRefs && (a.contextRefs.noteId === n.id || a.contextRefs.sourceNoteId === n.id)) ? 1 : 0;
          var bMine = (b.contextRefs && (b.contextRefs.noteId === n.id || b.contextRefs.sourceNoteId === n.id)) ? 1 : 0;
          if (bMine !== aMine) return bMine - aMine;
          return String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
        });
      if (activeGenTasks.length > 0) {
        // Detail page header keeps compact queue pill that opens the unified global queue modal
      }
      var noteQueueStripHtml = '';

      return '<section style="display:flex;flex-direction:column;gap:20px">'
        + '<div class="ea-pdp-top">'
        + '<div style="display:flex;align-items:center;gap:10px">'
        + '<button type="button" id="eaBackFromNote" class="ea-btn">' + ICONS.arrowLeft + '<span>返回</span></button>'
        + '<span style="font-size:12px;font-weight:600">笔记详情</span>'
        + '<span class="ea-tag sub">带货笔记 · 3:4</span>'
        + (n.publishStatus === 'published'
          ? '<span class="ea-tag ok">已发布' + ((n.xhsNoteId || n.douyinNoteId) ? ' · 作品ID ' + esc(n.xhsNoteId || n.douyinNoteId) : '') + '</span>'
          : n.publishStatus === 'delisted'
            ? '<span class="ea-tag">已清理</span>'
            : '<span class="ea-tag">未发布</span>')
        + '</div>'
        + '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">'
        + (activeGenTasks.length > 0
          ? '<button type="button" id="eaToggleNoteQueueBtn" class="ea-btn" style="border-color:#fca5a5;background:#fef2f2;color:#dc2626" title="查看进行中/排队中的实况生成任务">' + ICONS.loader + '<span>队列 ' + activeGenTasks.length + '</span></button>'
          : '')
        + '<span class="ea-tag ' + (((hasLiveNote || n.viralRefId) ? (imgs.length >= 1 && imgs.length <= 9) : imgCountOk) ? 'ok' : 'err') + '">' + imgs.length + ' 张图' + ((hasLiveNote || n.viralRefId) ? '' : '（需 3~9 张）') + '</span>'
        + (hasLiveNote
          ? '<button type="button" id="eaNoteImportPhotosBtn" class="ea-btn" ' + (ui.nePhotosImporting ? 'disabled' : '') + ' title="同步至 iPhone 相簿">'
            + (ui.nePhotosImporting ? (ICONS.loader + '<span>入库中</span>') : '入相册')
            + '</button>'
            + '<button type="button" class="ea-btn" data-promote-note-case="' + esc(n.id) + '" title="加入参考案例库">设为案例</button>'
          : '')
        + '<button type="button" id="eaReassembleNoteBtn" class="ea-btn" ' + (ui.neReassembling ? 'disabled' : '') + ' title="基于关联商品与本品素材重新组装配图与文案">'
        + (ui.neReassembling ? (ICONS.loader + '<span>组装中</span>') : (ICONS.sparkles + '<span>重组装</span>'))
        + '</button>'
        + '<button type="button" id="eaNotePublishQrBtn" class="ea-btn" style="border-color:#fecdd3;background:#fff1f2;color:#e11d48;font-weight:600" title="手机扫码发布">发布码</button>'
        + '<button type="button" class="ea-btn" data-replicate-note="' + esc(n.id) + '">复刻</button>'
        + '<button type="button" class="ea-btn" data-republish-note="' + esc(n.id) + '">' + (n.publishStatus === 'published' ? '重发' : '发布') + '</button>'
        + '<button type="button" id="eaSaveNoteBtn" class="ea-btn primary">保存</button>'
        + '</div></div>'
        + noteQueueStripHtml
        + '<input id="eaNeAddImgInput" type="file" accept="image/*,video/*,.heic,.heif,.zip,.pvt.zip" multiple style="display:none" />'
        + '<input id="eaNeReplaceImgInput" type="file" accept="image/*,video/*,.heic,.heif,.zip,.pvt.zip" style="display:none" />'

        + '<div class="ea-pdp-card">'
        + '<div>'
        + '<div class="ea-hero-box" style="aspect-ratio:3/4">'
        + (showNoteLiveVid
          ? '<video class="ea-auto-live" src="' + esc(videoUrl(curLiveItem.video)) + '" poster="' + esc(mediaUrl(heroSrc)) + '" muted loop playsinline autoplay controls style="width:100%;height:100%;object-fit:cover;display:block"></video>'
          : (heroSrc
            ? '<img src="' + esc(mediaUrl(heroSrc)) + '" alt="" style="cursor:zoom-in" data-preview-group="note" data-preview-idx="' + heroIdx + '" title="点击查看原图" />'
            : '<div class="ea-hero-empty"><span>暂无图文配图</span><button type="button" id="eaAddNoteImgBtnHero" class="ea-btn primary xs">导入</button></div>'))
        + (canPlayNoteLive
          ? '<span class="ea-case-live-badge">◌ LIVE</span>'
            + '<div class="ea-cd-mode-seg" style="top:auto;bottom:44px;right:10px">'
            + '<button type="button" class="ea-cd-mode-btn ' + (neModeNow === 'live' ? 'active' : '') + '" data-ne-live-mode="live">实况</button>'
            + '<button type="button" class="ea-cd-mode-btn ' + (neModeNow === 'image' ? 'active' : '') + '" data-ne-live-mode="image">图片</button>'
            + '</div>'
          : '')
        + (imgs.length > 0
          ? '<span class="ea-hero-badge">' + (heroIdx + 1) + ' / ' + imgs.length + ' · ' + esc(n.paradigm || '开箱实测') + '</span>'
            + '<div style="position:absolute;top:10px;right:10px;z-index:2;display:flex;align-items:center;gap:6px">'
            + '<button type="button" id="eaReplaceNoteHeroBtn" class="ea-btn xs" style="background:rgba(24,24,27,.78);color:#fff;border-color:rgba(255,255,255,.22);backdrop-filter:blur(4px)">' + ICONS.upload + '<span>替换</span></button>'
            + '<button type="button" id="eaRegenNoteSlotBtn" class="ea-btn xs" ' + (ui.neCoverPicker && ui.neCoverPicker.loading ? 'disabled ' : '') + 'style="background:rgba(24,24,27,.78);color:#fff;border-color:rgba(255,255,255,.22);backdrop-filter:blur(4px)" title="' + ((canPlayNoteLive && neModeNow === 'image') ? '从当前实况视频重新截取高光封面（0积分秒换）' : '重生成当前配图或实况视频') + '">' + ((ui.neCoverPicker && ui.neCoverPicker.loading) ? ICONS.loader : ICONS.sparkles) + '<span>' + ((ui.neCoverPicker && ui.neCoverPicker.loading) ? '抽帧中' : '重生成') + '</span></button>'
            + '</div>'
          : '')
        + (imgs.length > 1
          ? '<button type="button" id="eaNotePrev" class="ea-hero-nav prev">' + ICONS.chevronLeft + '</button>'
            + '<button type="button" id="eaNoteNext" class="ea-hero-nav next">' + ICONS.chevronRight + '</button>'
          : '')
        + '</div>'
        + ((canPlayNoteLive && neModeNow === 'image' && ui.neCoverPicker && ui.neCoverPicker.noteId === n.id && ui.neCoverPicker.slotIndex === heroIdx)
          ? '<div class="ea-cov-picker">'
            + '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px">'
            + '<span style="font-size:11.5px;font-weight:600;color:#27272a">选封面帧 · 0积分秒换</span>'
            + '<div style="display:flex;align-items:center;gap:6px">'
            + (ui.neCoverPicker.frames && ui.neCoverPicker.frames.length > 0
              ? '<button type="button" id="eaAutoPickLiveCoverBtn" class="ea-btn xs" ' + (ui.neCoverPicker.applying ? 'disabled' : '') + '>自动选</button>'
              : '')
            + '<button type="button" id="eaCloseLiveCoverPicker" class="ea-btn xs">关闭</button>'
            + '</div></div>'
            + (ui.neCoverPicker.loading
              ? '<div style="display:flex;align-items:center;justify-content:center;gap:6px;padding:18px 0;font-size:11.5px;color:#71717a">' + ICONS.loader + '<span>正在从实况视频抽取候选高光帧…</span></div>'
              : (ui.neCoverPicker.applying
                ? '<div style="display:flex;align-items:center;justify-content:center;gap:6px;padding:18px 0;font-size:11.5px;color:#2563eb">' + ICONS.loader + '<span>正在更新封面并同步实况包…</span></div>'
                : '<div class="ea-cov-grid">'
                  + (ui.neCoverPicker.frames || []).map(function (fr) {
                    return '<button type="button" class="ea-cov-card ' + (fr.isBest ? 'best' : '') + '" data-pick-live-cover="' + esc(String(fr.timeSec)) + '" title="点击设为第 ' + (heroIdx + 1) + ' 张实况封面（' + Number(fr.timeSec).toFixed(2) + 's）">'
                      + '<img src="' + fr.dataUrl + '" alt="" />'
                      + (fr.isBest ? '<span class="ea-cov-best">高光</span>' : '')
                      + '<span class="ea-cov-ts">' + Number(fr.timeSec).toFixed(1) + 's</span>'
                      + '</button>';
                  }).join('')
                  + '</div>'))
            + '</div>'
          : '')
        + '<div class="ea-strip">'
        + imgs.map(function (img, i) {
          var slLive = noteLiveArr[i] && noteLiveArr[i].video;
          return '<div class="ea-mini ' + (i === heroIdx ? 'active' : '') + '" draggable="true" data-drag-kind="note" data-drag-idx="' + i + '" data-ne-hero="' + i + '" style="cursor:pointer" title="点击切换配图，拖拽可调顺序">'
            + '<img src="' + esc(mediaUrl(img)) + '" alt="" draggable="false" />'
            + (slLive ? '<span style="position:absolute;left:3px;top:3px;padding:0 4px;border-radius:3px;background:rgba(24,24,27,.68);color:#fff;font-size:8.5px;font-weight:600;pointer-events:none">LIVE</span>' : '')
            + '<button type="button" class="ea-mini-del" data-del-note-img="' + i + '">×</button>'
            + '</div>';
        }).join('')
        + '<button type="button" id="eaAddNoteImgBtn" class="ea-add-slot" title="导入图片或实况视频">' + ICONS.imagePlus + '<span>导入</span></button>'
        + '</div>'
        + '</div>'

        + '<div style="display:flex;flex-direction:column;gap:16px;font-size:12px">'
        + '<div class="ea-box soft" style="display:flex;flex-direction:column;gap:8px">'
        + '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px">'
        + '<span style="font-weight:600;color:#27272a">' + (isOrganicNote ? '关联商品档案' : '挂载商品卡') + '</span>'
        + (isOrganicNote
          ? '<span class="ea-tag ok">✓ 非挂车互动拉流（发车不挂小黄车）</span>'
          : (mountReady
            ? '<span class="ea-tag ok">✓ 已上架可挂车 · ID ' + esc(mountPid) + '</span>'
            : '<span class="ea-tag err">⚠ 商品未上架（缺少真实商品 ID，发车将被拦截）</span>'))
        + '</div>'
        + '<select id="eaNeProfileSelect" class="ea-input" style="width:100%">'
        + (ui.data.baseProfiles || []).map(function (pr) {
          var pidTag = pr.douyinProductId ? (' [ID:' + pr.douyinProductId + ']') : ' [未上架]';
          return '<option value="' + esc(pr.id) + '" ' + (pr.id === n.baseProfileId ? 'selected' : '') + '>' + esc((pr.shortTitle || pr.title) + pidTag) + '</option>';
        }).join('')
        + '</select>'
        + '</div>'

        + '<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">'
        + '<div style="display:flex;align-items:center;gap:10px">'
        + '<span style="color:#71717a;font-weight:500">图文类型</span>'
        + '<div class="ea-seg">'
        + '<button type="button" class="ea-seg-btn sm ' + (!isOrganicNote ? 'active' : '') + '" data-ne-notetype="cart">挂车</button>'
        + '<button type="button" class="ea-seg-btn sm ' + (isOrganicNote ? 'active' : '') + '" data-ne-notetype="organic">非挂车</button>'
        + '</div>'
        + '</div>'
        + (angleLabel ? '<span class="ea-tag">母题 · ' + esc(angleLabel) + '</span>' : '')
        + '</div>'

        + '<div>'
        + '<label style="display:block;font-size:11px;color:#71717a;margin-bottom:6px">图文标题（≤20 字 · 高信息增量 + 真人分享口吻）</label>'
        + '<div class="ea-ai-input-wrap">'
        + '<input id="eaNeTitle" type="text" maxlength="20" class="ea-input ' + (ui.aiPolishFlash === 'note:title' ? 'ea-ai-flash' : '') + '" style="width:100%;font-weight:600;padding:8px 80px 8px 10px" value="' + esc(n.title) + '" />'
        + '<span class="ea-ai-input-tools">'
        + '<span id="eaNeTitleCount" class="ea-ai-char-cnt ' + (String(n.title || '').length > 20 ? 'over' : '') + '">' + String(n.title || '').length + '/20</span>'
        + '<button type="button" class="ea-ai-orb-btn" data-ai-polish-scope="note" data-ai-polish-field="title" ' + (ui.aiPolishLoading ? 'disabled' : '') + ' title="AI 润色标题（≤20字 · ' + (isOrganicNote ? 'KOC 好物分享' : 'KOL 好物推荐') + '风格）">' + (ui.aiPolishLoading === 'note:title' ? ICONS.loader : 'AI') + '</button>'
        + '</span></div>'
        + '</div>'

        + '<div>'
        + '<label style="display:block;font-size:11px;color:#71717a;margin-bottom:6px">图文正文（分段实测细节 + 劝退边界 + 评论提问）</label>'
        + '<div class="ea-ai-input-wrap">'
        + '<textarea id="eaNeBody" rows="6" class="ea-textarea ' + (ui.aiPolishFlash === 'note:body' ? 'ea-ai-flash' : '') + '" style="padding-right:38px;padding-bottom:32px" placeholder="讲清真实对比/踩坑细节、主动交代适合谁和劝退点，结尾抛一句低门槛评论提问...">' + esc(n.body) + '</textarea>'
        + '<span class="ea-ai-input-tools ta">'
        + '<button type="button" class="ea-ai-orb-btn" data-ai-polish-scope="note" data-ai-polish-field="body" ' + (ui.aiPolishLoading ? 'disabled' : '') + ' title="AI 润色正文（' + (isOrganicNote ? 'KOC 好物分享' : 'KOL 好物推荐') + '风格）">' + (ui.aiPolishLoading === 'note:body' ? ICONS.loader : 'AI') + '</button>'
        + '</span></div>'
        + '</div>'

        + '<div>'
        + '<label style="display:block;font-size:11px;color:#71717a;margin-bottom:6px">话题标签（空格分隔，大盘基础机型词 + 精准痛点词）</label>'
        + '<div class="ea-ai-input-wrap">'
        + '<input id="eaNeHashtags" type="text" class="ea-input ' + (ui.aiPolishFlash === 'note:hashtags' ? 'ea-ai-flash' : '') + '" style="width:100%;padding-right:38px" value="' + esc(hashtagsText) + '" />'
        + '<span class="ea-ai-input-tools">'
        + '<button type="button" class="ea-ai-orb-btn" data-ai-polish-scope="note" data-ai-polish-field="hashtags" ' + (ui.aiPolishLoading ? 'disabled' : '') + ' title="AI 润色话题标签（精准 4 层人货场标签）">' + (ui.aiPolishLoading === 'note:hashtags' ? ICONS.loader : 'AI') + '</button>'
        + '</span></div>'
        + '</div>'
        + '</div></div>'
        + '</section>';
    }

    function renderVideoDetail() {
      var v = ui.veDraft;
      if (!v) return '';
      var linkedProf = getProfile(v.baseProfileId);
      var mountPid = String(v.douyinProductId || (linkedProf && linkedProf.douyinProductId) || '').trim();
      var mountReady = Boolean(mountPid && linkedProf && linkedProf.publishStatus !== 'delisted');
      var hasVideo = Boolean(String(v.videoFile || '').trim());
      var coverSrc = v.coverImage || (linkedProf && linkedProf.mainImages && linkedProf.mainImages[0]) || '001.jpg';
      var hashtagsText = Array.isArray(v.hashtags) ? v.hashtags.map(function (h) { return '#' + h; }).join(' ') : '';

      return '<section style="display:flex;flex-direction:column;gap:20px">'
        + '<div class="ea-pdp-top">'
        + '<div style="display:flex;align-items:center;gap:10px">'
        + '<button type="button" id="eaBackFromVideo" class="ea-btn">' + ICONS.arrowLeft + '<span>返回</span></button>'
        + '<span style="font-size:12px;font-weight:600">视频详情</span>'
        + '<span class="ea-tag sub">带货视频 · 9:16 · ' + esc(v.durationSec || 5) + 's</span>'
        + (v.publishStatus === 'published'
          ? '<span class="ea-tag ok">已发布' + (v.douyinVideoId ? ' · 视频ID ' + esc(v.douyinVideoId) : '') + '</span>'
          : v.publishStatus === 'delisted'
            ? '<span class="ea-tag">已清理</span>'
            : '<span class="ea-tag">未发布</span>')
        + '</div>'
        + '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">'
        + '<span class="ea-tag ' + (hasVideo ? 'ok' : 'err') + '">' + (hasVideo ? '✓ 视频文件就绪' : '⚠ 缺少视频文件') + '</span>'
        + '<button type="button" class="ea-btn" data-republish-video="' + esc(v.id) + '">' + (v.publishStatus === 'published' ? '重发' : '发布') + '</button>'
        + '<button type="button" id="eaSaveVideoBtn" class="ea-btn primary">保存</button>'
        + '</div></div>'
        + '<input id="eaVeReplaceVideoInput" type="file" accept="video/mp4,video/webm,video/quicktime,.mp4,.mov,.webm,.m4v" style="display:none" />'
        + '<input id="eaVeReplaceCoverInput" type="file" accept="image/*" style="display:none" />'

        + '<div class="ea-pdp-card">'
        + '<div>'
        + (function () {
          var isCoverPreview = ui.vePreviewSource === 'cover' && Boolean(coverSrc);
          return '<div class="ea-hero-box" style="aspect-ratio:9/16;max-height:500px;background:#09090b">'
            + (isCoverPreview
              ? '<img src="' + esc(mediaUrl(coverSrc)) + '" alt="" style="width:100%;height:100%;object-fit:contain;cursor:zoom-in" data-preview-img="' + esc(coverSrc) + '" data-preview-label="视频首帧封面" title="点击查看原图" />'
              : hasVideo
                ? '<video src="' + esc(videoUrl(v.videoFile)) + '" '
                  + (coverSrc ? 'poster="' + esc(mediaUrl(coverSrc)) + '" ' : '')
                  + 'controls playsinline preload="metadata" style="width:100%;height:100%;object-fit:contain;background:#09090b"></video>'
                : '<div class="ea-hero-empty" style="color:#d4d4d8"><span>暂无带货视频文件</span><button type="button" id="eaAddVideoBtnHero" class="ea-btn primary xs">导入</button></div>')
            + '<span class="ea-hero-badge">' + (isCoverPreview ? '首帧封面' : (esc(v.paradigm || '开箱上手') + ' · ' + esc(v.durationSec || 5) + 's')) + '</span>'
            + '<div style="position:absolute;top:10px;right:10px;z-index:2;display:flex;align-items:center;gap:6px">'
            + '<button type="button" id="eaReplaceVideoBtn" class="ea-btn xs" style="background:rgba(24,24,27,.78);color:#fff;border-color:rgba(255,255,255,.22);backdrop-filter:blur(4px)">' + ICONS.upload + '<span>替换</span></button>'
            + '<button type="button" id="eaRegenVideoBtn" class="ea-btn xs" style="background:rgba(24,24,27,.78);color:#fff;border-color:rgba(255,255,255,.22);backdrop-filter:blur(4px)">' + ICONS.sparkles + '<span>重生成</span></button>'
            + '</div>'
            + '</div>'
            + '<div class="ea-strip" style="align-items:center">'
            + '<div class="ea-mini ' + (!isCoverPreview ? 'active' : '') + '" data-ve-preview="video" style="background:#18181b;cursor:pointer" title="切换到视频播放">'
            + (coverSrc ? '<img src="' + esc(mediaUrl(coverSrc)) + '" alt="" style="opacity:.72" />' : '')
            + '<span style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:#fff;pointer-events:none">' + ICONS.play + '</span>'
            + '<span style="position:absolute;left:2px;bottom:2px;padding:0 3px;border-radius:3px;background:rgba(0,0,0,.68);color:#fff;font-size:9px;line-height:14px;pointer-events:none">视频</span>'
            + '</div>'
            + (coverSrc
              ? '<div class="ea-mini ' + (isCoverPreview ? 'active' : '') + '" data-ve-preview="cover" style="cursor:pointer" title="切换到首帧封面预览">'
                + '<img src="' + esc(mediaUrl(coverSrc)) + '" alt="" />'
                + '<span style="position:absolute;left:2px;bottom:2px;padding:0 3px;border-radius:3px;background:rgba(0,0,0,.68);color:#fff;font-size:9px;line-height:14px;pointer-events:none">封面</span>'
                + '</div>'
              : '')
            + '<div style="margin-left:auto;display:flex;align-items:center;gap:6px;flex-shrink:0">'
            + '<button type="button" id="eaReplaceVideoCoverBtn" class="ea-btn xs">换封面</button>'
            + '<button type="button" id="eaRegenVideoCoverBtn" class="ea-btn xs">' + ICONS.sparkles + '<span>生封面</span></button>'
            + '</div>'
            + '</div>';
        })()
        + '</div>'

        + '<div style="display:flex;flex-direction:column;gap:16px;font-size:12px">'
        + '<div class="ea-box soft" style="display:flex;flex-direction:column;gap:8px">'
        + '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px">'
        + '<span style="font-weight:600;color:#27272a">挂载商品卡</span>'
        + (mountReady
          ? '<span class="ea-tag ok">✓ 已上架可挂车 · ID ' + esc(mountPid) + '</span>'
          : '<span class="ea-tag err">⚠ 商品未上架（缺少真实商品 ID，发车将被拦截）</span>')
        + '</div>'
        + '<select id="eaVeProfileSelect" class="ea-input" style="width:100%">'
        + (ui.data.baseProfiles || []).map(function (pr) {
          var pidTag = pr.douyinProductId ? (' [ID:' + pr.douyinProductId + ']') : ' [未上架]';
          return '<option value="' + esc(pr.id) + '" ' + (pr.id === v.baseProfileId ? 'selected' : '') + '>' + esc((pr.shortTitle || pr.title) + pidTag) + '</option>';
        }).join('')
        + '</select>'
        + '</div>'

        + '<div style="display:flex;align-items:center;gap:10px">'
        + '<span style="color:#71717a;font-weight:500">运镜范式</span>'
        + '<div class="ea-seg">'
        + ['开箱上手', '细节特写实测', '桌面随身展示'].map(function (pd) {
          return '<button type="button" class="ea-seg-btn sm ' + (v.paradigm === pd ? 'active' : '') + '" data-ve-paradigm="' + esc(pd) + '">' + esc(pd) + '</button>';
        }).join('')
        + '</div>'
        + '</div>'

        + '<div>'
        + '<label style="display:block;font-size:11px;color:#71717a;margin-bottom:6px">视频标题（强电商意图 + 真人分享口吻）</label>'
        + '<input id="eaVeTitle" type="text" maxlength="40" class="ea-input" style="width:100%;font-weight:600;padding:8px 10px" value="' + esc(v.title) + '" />'
        + '</div>'

        + '<div>'
        + '<label style="display:block;font-size:11px;color:#71717a;margin-bottom:6px">视频正文 / 口播文案</label>'
        + '<textarea id="eaVeBody" rows="4" class="ea-textarea" placeholder="像真人开箱安利一样讲清亮点与实测手感，自然引导左下角商品卡...">' + esc(v.body) + '</textarea>'
        + '</div>'

        + '<div>'
        + '<label style="display:block;font-size:11px;color:#71717a;margin-bottom:6px">话题标签（空格分隔，大盘基础机型词 + 精准痛点词）</label>'
        + '<input id="eaVeHashtags" type="text" class="ea-input" style="width:100%" value="' + esc(hashtagsText) + '" />'
        + '</div>'

        + '<div>'
        + '<label style="display:block;font-size:11px;color:#71717a;margin-bottom:6px">图生视频运镜提示词（Seedance，点击重生成时生效）</label>'
        + '<textarea id="eaVePrompt" rows="3" class="ea-textarea" placeholder="9:16 竖屏手机实拍运镜描述...">' + esc(v.videoPrompt || '') + '</textarea>'
        + '</div>'
        + '</div></div>'
        + '</section>';
    }



    function renderTaskModal() {
      var m = ui.taskModal;
      if (!m) return '';
      // 发布/同步平台候选：按 platforms[].capabilities 计算，未声明该能力的平台不出现对应按钮。
      var pubBatch = describeQueueBatch(queueItemsForState(ui.data, m.contextRefs));
      var pubCaps = pubBatch.primary === 'mixed'
        ? ['card.publish', 'note.publish', 'video.publish']
        : [pubBatch.primary === 'note' ? 'note.publish' : (pubBatch.primary === 'video' ? 'video.publish' : 'card.publish')];
      var pubPlatIds = platformIdsForCaps(ui.data, pubCaps);
      var pubPlatNow = String((m.contextRefs && m.contextRefs.publishPlatform) || '').toLowerCase();
      if (pubPlatIds.indexOf(pubPlatNow) < 0) pubPlatNow = pubPlatIds[0] || '';
      var syncPlatIds = platformIdsForCaps(ui.data, ['products.sync']);
      var syncPlatNow = String((m.contextRefs && m.contextRefs.syncPlatform) || '').toLowerCase();
      if (syncPlatIds.indexOf(syncPlatNow) < 0) syncPlatNow = syncPlatIds[0] || '';
      var meta = resolveTaskMeta(m.command, m.contextRefs, ui.data, m.task && m.task.fallbackContext);
      var task = m.task;
      var isDispatched = Boolean(task);
      var statusText = !task ? '待启动'
        : task.status === 'done' ? ('✓ 执行完成' + (task.elapsedMs ? ' · ' + (task.elapsedMs / 1000).toFixed(1) + 's' : ''))
          : task.status === 'waiting_auth' ? '等待人工验证（0 Token 暂停）'
            : task.status === 'needs_fallback' ? '页面改版 · 待 Agent 自愈'
              : task.status === 'failed' ? '执行失败'
                : '执行中…';
      var modeLabel = task && task.runnerMode === 'api' ? 'API 直出' : task && task.runnerMode === 'agent_fallback' ? 'Agent 自愈' : '0 Token 极速脚本';
      var activeStep = task ? Number(task.stepIndex || 0) : 0;
      var logs = (task && task.logs) || [];
      var latestLog = logs.length > 0 ? logs[logs.length - 1] : null;
      var logsExpanded = Boolean(m.showLogs || (!m.logsToggled && task && (task.status === 'failed' || task.status === 'needs_fallback')));

      // Pre-compute generate_image controls for clean header + Composer toolbar split
      var isGenImage = m.command === 'generate_image';
      var isSyncProducts = Boolean(m.contextRefs && m.contextRefs.mode === 'sync_products');
      var isGenerateScenes = Boolean(m.contextRefs && m.contextRefs.mode === 'generate_scenes');
      var isRegenSlot = Boolean(m.contextRefs && m.contextRefs.mode === 'regenerate_slot');
      var isRegenNoteSlot = Boolean(m.contextRefs && m.contextRefs.mode === 'regenerate_note_slot');
      var isRegenVideo = Boolean(m.contextRefs && m.contextRefs.mode === 'regenerate_video');
      var isRegenVideoCover = Boolean(m.contextRefs && m.contextRefs.mode === 'regenerate_video_cover');
      var isVideoType = !isGenerateScenes && (isRegenVideo || isRegenVideoCover || Boolean(m.contextRefs && m.contextRefs.contentType === 'video'));
      var isNoteType = !isGenerateScenes && !isVideoType && (isRegenNoteSlot || Boolean(m.contextRefs && m.contextRefs.contentType === 'note'));
      var isCardType = !isGenerateScenes && !isVideoType && !isNoteType;
      var showCarrierSwitch = isGenImage && !isDispatched && !isGenerateScenes && !isRegenSlot && !isRegenNoteSlot && !isRegenVideo && !isRegenVideoCover;

      var jm = ui.jimengMeta || {};
      var models = Array.isArray(jm.models) ? jm.models : [];
      var curModel = (m.contextRefs && m.contextRefs.jimengModel) || '';
      var activeModelObj = models.find(function (x) { return x.key === curModel; }) || models[0] || null;
      var resOpts = (activeModelObj && Array.isArray(activeModelObj.resolutions) && activeModelObj.resolutions.length)
        ? activeModelObj.resolutions
        : ['1.5k', '2k', '1k'];
      var curRes = (m.contextRefs && m.contextRefs.jimengResolution) || '1.5k';
      if (resOpts.indexOf(curRes) < 0) curRes = resOpts[0];
      var autoLabel = activeModelObj ? ('自动 · ' + activeModelObj.name) : '自动 (Seedream)';
      var curScope = (m.contextRefs && m.contextRefs.imageScope === 'first') ? 'first' : 'all';
      var curParadigm = (m.contextRefs && m.contextRefs.paradigm) || (isVideoType ? '开箱上手' : '开箱实测');
      var curImgMode = (m.contextRefs && m.contextRefs.imageMode === 'reuse_set')
        ? 'reuse_set'
        : ((m.contextRefs && m.contextRefs.imageMode === 'cover_only') ? 'cover_only' : 'ai_ugc');
      var curVidMode = (m.contextRefs && m.contextRefs.videoMode === 'reuse_main_video')
        ? 'reuse_main_video'
        : ((m.contextRefs && m.contextRefs.videoMode === 'cover_only') ? 'cover_only' : 'ai_seedance');
      var curVidDur = Number((m.contextRefs && m.contextRefs.durationSec) || 5);
      var videoModels = Array.isArray(jm.videoModels) ? jm.videoModels : [];
      var curVidModel = (m.contextRefs && m.contextRefs.jimengVideoModel) || '';
      var activeVidModelObj = videoModels.find(function (x) { return x.key === curVidModel; }) || videoModels[0] || null;
      var autoVidLabel = activeVidModelObj ? ('自动 · ' + activeVidModelObj.name) : '自动 (Seedance)';
      var ratioLabel = isGenerateScenes ? '3:4 ' : (isVideoType ? '9:16 ' : (isNoteType ? '3:4 ' : '1:1 '));
      var profChip = (m.chips || []).find(function (c) { return c.type === 'profile' && c.id; });
      var targetProf = (m.contextRefs && m.contextRefs.profileId ? getProfile(m.contextRefs.profileId) : null)
        || (profChip ? getProfile(profChip.id) : null)
        || (ui.data.baseProfiles[0] || null);
      var totalMains = (targetProf && Array.isArray(targetProf.mainImages) && targetProf.mainImages.length) ? targetProf.mainImages.length : 1;
      var effectiveScenes = [];
      var sharedLibScenes = (ui.data && Array.isArray(ui.data.sceneLibrary))
        ? ui.data.sceneLibrary.filter(function (sc) { return sc && sc.image && sc.assetKind !== 'pain' && sc.assetKind !== 'hand'; })
        : [];
      var sharedHandAssets = (ui.data && Array.isArray(ui.data.sceneLibrary))
        ? ui.data.sceneLibrary.filter(function (sc) { return sc && sc.image && sc.assetKind === 'hand'; })
        : [];
      var sharedPainAssets = (ui.data && Array.isArray(ui.data.sceneLibrary))
        ? ui.data.sceneLibrary.filter(function (sc) { return sc && sc.image && sc.assetKind === 'pain'; })
        : [];
      var otherScenes = [];
      var seenScIds = {};
      var seenScImgs = {};
      sharedLibScenes.forEach(function (sc) {
        if (sc && sc.id) seenScIds[sc.id] = true;
        if (sc && sc.image) seenScImgs[sc.image] = true;
      });
      if (targetProf) {
        effectiveScenes = (Array.isArray(targetProf.sceneImages) ? targetProf.sceneImages : []).filter(function (sc) { return sc && sc.image; });
        if (effectiveScenes.length === 0 && targetProf.parentId) {
          var parentProf = getProfile(targetProf.parentId);
          if (parentProf && Array.isArray(parentProf.sceneImages)) {
            effectiveScenes = parentProf.sceneImages.filter(function (sc) { return sc && sc.image; });
          }
        }
        effectiveScenes.forEach(function (sc) { if (sc && sc.id) seenScIds[sc.id] = true; if (sc && sc.image) seenScImgs[sc.image] = true; });
      }
      ((ui.data && ui.data.baseProfiles) || []).forEach(function (bp) {
        if (!bp || (targetProf && bp.id === targetProf.id)) return;
        (bp.sceneImages || []).forEach(function (sc) {
          if (sc && sc.id && sc.image && !seenScIds[sc.id] && !seenScImgs[sc.image]) {
            seenScIds[sc.id] = true;
            seenScImgs[sc.image] = true;
            otherScenes.push({ id: sc.id, scene: sc.scene, owner: bp.shortTitle || bp.title || '' });
          }
        });
      });
      var curSceneImageId = (m.contextRefs && m.contextRefs.sceneImageId) || '';
      var curSceneCount = Math.max(1, Math.min(6, Number((m.contextRefs && m.contextRefs.sceneCount) || 3)));
      var needImageGenForVideo = isRegenVideoCover || (isVideoType && !isRegenVideo && curVidMode === 'cover_only');
      var isZeroCreditReuse = isGenImage && !isGenerateScenes && ((isVideoType && !needImageGenForVideo && !isRegenVideo && curVidMode === 'reuse_main_video')
        || (isNoteType && !isRegenNoteSlot && curImgMode === 'reuse_set'));
      var useVideoModelAdv = isGenImage && isVideoType && !needImageGenForVideo && (isRegenVideo || curVidMode === 'ai_seedance');
      var useImageModelAdv = isGenImage && !isZeroCreditReuse && !useVideoModelAdv;
      var rawEditMode = (m.contextRefs && m.contextRefs.imageEditMode) || 'copy_only';
      var curImageEditMode = useVideoModelAdv
        ? ((rawEditMode === 'copy_and_bg' || rawEditMode === 'bg_only') ? rawEditMode : 'copy_only')
        : (rawEditMode === 'bg_only' ? 'bg_only' : 'copy_only');
      var profSets = (targetProf && Array.isArray(targetProf.imageSets)) ? targetProf.imageSets : [];
      var curSourceSetId = (m.contextRefs && m.contextRefs.sourceImageSetId) || '';
      var curCarrierType = isVideoType ? 'video' : (isNoteType ? 'note' : 'card');
      var showCopyPicker = isGenImage && !isDispatched && !isGenerateScenes && !isRegenSlot && !isRegenNoteSlot && !isRegenVideo && !isRegenVideoCover;
      var copyOptions = showCopyPicker ? getMatchingCopyOptions(ui.data, targetProf ? targetProf.id : '', curCarrierType) : [];
      var selectedCopyVal = '';
      if (showCopyPicker && m.contextRefs) {
        if (m.contextRefs.sceneId && m.contextRefs.variantId) {
          selectedCopyVal = 'scene::' + m.contextRefs.sceneId + '::' + m.contextRefs.variantId;
        } else if (m.contextRefs.copyPackId) {
          selectedCopyVal = curCarrierType === 'card'
            ? (m.contextRefs.copyPackId + '::card')
            : (m.contextRefs.copyPackId + '::' + (m.contextRefs.copyAssetId || ''));
        }
      }
      var selectedCopyOpt = copyOptions.find(function (o) { return o.value === selectedCopyVal; }) || null;

      var credBadge = '';
      if (isGenImage) {
        if (isZeroCreditReuse) {
          credBadge = '<span class="ea-tag ok">本地复用</span>';
        } else if (jm.loading && !jm.loaded) {
          credBadge = '<span style="font-size:11px;color:#a1a1aa">积分读取中…</span>';
        } else if (jm.signedIn && jm.credits) {
          var low = jm.credits.total <= 0 || (jm.minCreditsToKeep > 0 && jm.credits.total <= jm.minCreditsToKeep);
          credBadge = '<span class="ea-tag ' + (low ? 'err' : 'ok') + '">即梦积分 ' + esc(jm.credits.total) + '</span>';
        } else if (jm.loaded && !jm.signedIn) {
          credBadge = '<span class="ea-tag warn">即梦未登录</span>';
        }
      }

      var composerToolsHtml = '';
      if (isGenImage) {
        if (isGenerateScenes) {
          composerToolsHtml += (m.contextRefs && m.contextRefs.singleScene)
            ? '<span class="ea-tag" style="font-size:12px;padding:4px 10px;flex-shrink:0">重生成 1 张场景图</span>'
            : '<select id="eaSceneCountSelect" class="ea-composer-select" title="生成场景数量">'
              + [1, 2, 3, 4].map(function (n) {
                return '<option value="' + n + '" ' + (curSceneCount === n ? 'selected' : '') + '>生成 ' + n + ' 张场景图</option>';
              }).join('')
              + '</select>';
        } else if (isRegenSlot) {
          composerToolsHtml += '<span class="ea-tag" style="font-size:12px;padding:4px 10px;flex-shrink:0">第 ' + (Number(m.contextRefs.slotIndex || 0) + 1) + ' 张主图</span>';
        } else if (isRegenNoteSlot) {
          composerToolsHtml += '<span class="ea-tag" style="font-size:12px;padding:4px 10px;flex-shrink:0">第 ' + (Number(m.contextRefs.slotIndex || 0) + 1) + ' 张配图</span>';
        } else if (isRegenVideoCover) {
          composerToolsHtml += '<span class="ea-tag" style="font-size:12px;padding:4px 10px;flex-shrink:0">9:16 封面</span>';
        } else if (isRegenVideo) {
          composerToolsHtml += '<span class="ea-tag" style="font-size:12px;padding:4px 10px;flex-shrink:0">9:16 视频</span>';
        } else if (isVideoType) {
          var hasTargetMainVideo = Boolean(targetProf && ((Array.isArray(targetProf.imageSets) && targetProf.imageSets[0] && targetProf.imageSets[0].mainVideo) || targetProf.mainVideo));
          composerToolsHtml += '<select id="eaVideoModeSelect" class="ea-composer-select" title="生成方式">'
            + '<option value="ai_seedance" ' + (curVidMode === 'ai_seedance' ? 'selected' : '') + '>' + (hasTargetMainVideo ? '基于主图视频' : '图生视频') + '</option>'
            + '<option value="cover_only" ' + (curVidMode === 'cover_only' ? 'selected' : '') + '>仅生成封面</option>'
            + '<option value="reuse_main_video" ' + (curVidMode === 'reuse_main_video' ? 'selected' : '') + '>复用视频</option>'
            + '</select>';
        } else if (isNoteType) {
          var curNoteType = (m.contextRefs && m.contextRefs.noteType === 'organic') ? 'organic' : 'cart';
          composerToolsHtml += '<select id="eaNoteImgModeSelect" class="ea-composer-select" title="生图方式">'
            + '<option value="cover_only" ' + (curImgMode === 'cover_only' ? 'selected' : '') + '>仅生成封面</option>'
            + '<option value="ai_ugc" ' + (curImgMode === 'ai_ugc' ? 'selected' : '') + '>生成全部</option>'
            + '<option value="reuse_set" ' + (curImgMode === 'reuse_set' ? 'selected' : '') + '>复用套图</option>'
            + '</select>'
            + '<select id="eaNoteTypeSelect" class="ea-composer-select" title="图文类型（非挂车图文用于拉互动与测选题）">'
            + '<option value="cart" ' + (curNoteType === 'cart' ? 'selected' : '') + '>挂车图文</option>'
            + '<option value="organic" ' + (curNoteType === 'organic' ? 'selected' : '') + '>非挂车图文</option>'
            + '</select>';
        } else {
          composerToolsHtml += '<select id="eaJimengScopeSelect" class="ea-composer-select" title="主图范围">'
            + '<option value="all" ' + (curScope === 'all' ? 'selected' : '') + '>全部主图 (' + totalMains + ')</option>'
            + '<option value="first" ' + (curScope === 'first' ? 'selected' : '') + '>仅首图</option>'
            + '</select>';
        }
        if (m.contextRefs && m.contextRefs.parentWinnerRaceId) {
          var curVarAxis = m.contextRefs.variantAxis || 'hook';
          composerToolsHtml += '<select id="eaVariantAxisSelect" class="ea-composer-select" style="border-color:#10b981;color:#047857;background:#f0fdf4" title="单变量追变体：锁死卖点×场景，每次只改表达层一个元素">'
            + '<option value="hook" ' + (curVarAxis === 'hook' ? 'selected' : '') + '>只换 · 开头钩子</option>'
            + '<option value="visual" ' + (curVarAxis === 'visual' ? 'selected' : '') + '>只换 · 画面风格</option>'
            + '<option value="structure" ' + (curVarAxis === 'structure' ? 'selected' : '') + '>只换 · 文案结构</option>'
            + '</select>';
        }

        if (useVideoModelAdv) {
          composerToolsHtml += '<select id="eaImageEditModeSelect" class="ea-composer-select" title="视频编辑模式">'
            + '<option value="copy_only" ' + (curImageEditMode === 'copy_only' ? 'selected' : '') + '>只加文案（字幕声音）</option>'
            + '<option value="bg_only" ' + (curImageEditMode === 'bg_only' ? 'selected' : '') + '>只改背景</option>'
            + '<option value="copy_and_bg" ' + (curImageEditMode === 'copy_and_bg' ? 'selected' : '') + '>只加文案和背景</option>'
            + '</select>';
          if (curImageEditMode === 'bg_only' || curImageEditMode === 'copy_and_bg') {
            if (sharedLibScenes.length > 0 || effectiveScenes.length > 0 || otherScenes.length > 0) {
              var autoVidScName = (effectiveScenes[0] && effectiveScenes[0].scene)
                || (sharedLibScenes[0] && sharedLibScenes[0].name)
                || '';
              composerToolsHtml += '<select id="eaSceneImageSelect" class="ea-composer-select" title="参考使用场景图">'
                + (autoVidScName
                  ? '<option value="" ' + (!curSceneImageId ? 'selected' : '') + '>场景图 · 自动(' + esc(autoVidScName.slice(0, 10)) + ')</option>'
                  : '<option value="" ' + (!curSceneImageId ? 'selected' : '') + '>选择实拍场景图</option>')
                + sharedLibScenes.map(function (sc) {
                  var tag = sc.source === 'real_shot' ? '实拍' : 'AI';
                  var win = Number(sc.orders || 0) > 0 ? (' · ' + sc.orders + '单') : '';
                  return '<option value="' + esc(sc.id) + '" ' + (curSceneImageId === sc.id ? 'selected' : '') + '>' + tag + ' · ' + esc((sc.name || sc.spaceType || '').slice(0, 14)) + win + '</option>';
                }).join('')
                + effectiveScenes.map(function (sc) {
                  return '<option value="' + esc(sc.id) + '" ' + (curSceneImageId === sc.id ? 'selected' : '') + '>本品场景 · ' + esc(sc.scene.slice(0, 14)) + '</option>';
                }).join('')
                + otherScenes.map(function (sc) {
                  return '<option value="' + esc(sc.id) + '" ' + (curSceneImageId === sc.id ? 'selected' : '') + '>复用 · ' + esc(sc.owner.slice(0, 8)) + ' / ' + esc(sc.scene.slice(0, 10)) + '</option>';
                }).join('')
                + '</select>';
            } else {
              composerToolsHtml += '<span class="ea-tag warn" style="font-size:11px;padding:3px 8px;flex-shrink:0" title="可先在产品库「实拍场景库」批量上传实拍场景图">暂无场景图</span>';
            }
          }
          composerToolsHtml += '<select id="eaVideoDurSelect" class="ea-composer-select ea-mono" title="视频时长">'
            + [5, 8, 10].map(function (sec) {
              return '<option value="' + sec + '" ' + (curVidDur === sec ? 'selected' : '') + '>' + sec + 's</option>';
            }).join('')
            + '</select>';
          if (m.showAdvanced) {
            composerToolsHtml += '<select id="eaJimengVideoModelSelect" class="ea-composer-select" title="视频模型">'
              + '<option value="">' + esc(autoVidLabel) + '</option>'
              + videoModels.map(function (md) {
                return '<option value="' + esc(md.key) + '" ' + (curVidModel === md.key ? 'selected' : '') + '>' + esc(md.name) + '</option>';
              }).join('')
              + '</select>';
          }
          composerToolsHtml += '<button type="button" id="eaToggleAdvGenBtn" class="ea-btn ghost xs" style="color:#71717a">' + (m.showAdvanced ? '收起' : '高级 ▾') + '</button>';
        } else if (isNoteType && !isRegenNoteSlot && curImgMode === 'reuse_set') {
          if (profSets.length > 0) {
            var baseMainCnt = (profSets[0] && Array.isArray(profSets[0].mainImages)) ? profSets[0].mainImages.length : (Array.isArray(targetProf && targetProf.mainImages) ? targetProf.mainImages.length : 0);
            composerToolsHtml += '<select id="eaSourceSetSelect" class="ea-composer-select" title="选择要复用的商品套图">'
              + '<option value="" ' + (!curSourceSetId ? 'selected' : '') + '>' + esc((profSets[0] && profSets[0].name) || '套图1') + ' (' + baseMainCnt + '张)</option>'
              + profSets.slice(1).map(function (st) {
                var cnt = (Array.isArray(st.mainImages) && st.mainImages.length > 0) ? st.mainImages.length : baseMainCnt;
                return '<option value="' + esc(st.id) + '" ' + (curSourceSetId === st.id ? 'selected' : '') + '>' + esc(st.name || st.id) + ' (' + cnt + '张)</option>';
              }).join('')
              + '</select>';
          }
        } else if (useImageModelAdv) {
          if (!isGenerateScenes) {
            if (m.showAdvanced && profSets.length > 1 && !isRegenSlot && !isRegenNoteSlot) {
              composerToolsHtml += '<select id="eaSourceSetSelect" class="ea-composer-select" title="选择垫图底图套图（支持基于已换好背景的无字套图直接叠字）">'
                + '<option value="" ' + (!curSourceSetId ? 'selected' : '') + '>底图 · ' + esc((profSets[0] && profSets[0].name) || '套图1') + '</option>'
                + profSets.slice(1).map(function (st) {
                  return '<option value="' + esc(st.id) + '" ' + (curSourceSetId === st.id ? 'selected' : '') + '>底图 · ' + esc(st.name || st.id) + '</option>';
                }).join('')
                + '</select>';
            }
            composerToolsHtml += '<select id="eaImageEditModeSelect" class="ea-composer-select" title="生图方式">'
              + '<option value="copy_only" ' + (curImageEditMode === 'copy_only' ? 'selected' : '') + '>只加文案</option>'
              + '<option value="bg_only" ' + (curImageEditMode === 'bg_only' ? 'selected' : '') + '>只改背景</option>'
              + '</select>';
            if (curImageEditMode === 'bg_only') {
              if (sharedLibScenes.length > 0 || effectiveScenes.length > 0 || otherScenes.length > 0) {
                var autoImgScName = (effectiveScenes[0] && effectiveScenes[0].scene)
                  || (sharedLibScenes[0] && sharedLibScenes[0].name)
                  || '';
                composerToolsHtml += '<select id="eaSceneImageSelect" class="ea-composer-select" title="参考使用场景图">'
                  + (autoImgScName
                    ? '<option value="" ' + (!curSceneImageId ? 'selected' : '') + '>背景图 · 自动(' + esc(autoImgScName.slice(0, 10)) + ')</option>'
                    : '<option value="" ' + (!curSceneImageId ? 'selected' : '') + '>选择实拍场景图</option>')
                  + sharedLibScenes.map(function (sc) {
                    var tag = sc.source === 'real_shot' ? '实拍' : 'AI';
                    var win = Number(sc.orders || 0) > 0 ? (' · ' + sc.orders + '单') : '';
                    return '<option value="' + esc(sc.id) + '" ' + (curSceneImageId === sc.id ? 'selected' : '') + '>' + tag + ' · ' + esc((sc.name || sc.spaceType || '').slice(0, 14)) + win + '</option>';
                  }).join('')
                  + effectiveScenes.map(function (sc) {
                    return '<option value="' + esc(sc.id) + '" ' + (curSceneImageId === sc.id ? 'selected' : '') + '>本品背景 · ' + esc(sc.scene.slice(0, 14)) + '</option>';
                  }).join('')
                  + otherScenes.map(function (sc) {
                    return '<option value="' + esc(sc.id) + '" ' + (curSceneImageId === sc.id ? 'selected' : '') + '>复用 · ' + esc(sc.owner.slice(0, 8)) + ' / ' + esc(sc.scene.slice(0, 10)) + '</option>';
                  }).join('')
                  + '</select>';
              } else {
                composerToolsHtml += '<span class="ea-tag warn" style="font-size:11px;padding:3px 8px;flex-shrink:0" title="可先在产品库「实拍场景库」批量上传实拍背景图">暂无背景图</span>';
              }
            }
          }
          if (m.showAdvanced) {
            composerToolsHtml += '<select id="eaJimengModelSelect" class="ea-composer-select" title="生图模型">'
              + '<option value="">' + esc(autoLabel) + '</option>'
              + models.map(function (md) {
                return '<option value="' + esc(md.key) + '" ' + (curModel === md.key ? 'selected' : '') + '>' + esc(md.name) + '</option>';
              }).join('')
              + '</select>'
              + '<select id="eaJimengResSelect" class="ea-composer-select ea-mono" title="画幅分辨率">'
              + resOpts.map(function (r) {
                return '<option value="' + esc(r) + '" ' + (curRes === r ? 'selected' : '') + '>' + ratioLabel + esc(r.toUpperCase()) + '</option>';
              }).join('')
              + '</select>';
          }
          composerToolsHtml += '<button type="button" id="eaToggleAdvGenBtn" class="ea-btn ghost xs" style="color:#71717a">' + (m.showAdvanced ? '收起' : '高级 ▾') + '</button>';
        }
      } else if (isSyncProducts) {
        composerToolsHtml += '<span class="ea-composer-pill">'
          + '<span>导入</span>'
          + '<input id="eaSyncLimitInput" type="number" min="1" max="10" step="1" class="ea-inline-input ea-mono" style="width:46px;padding:1px 4px;text-align:center;font-size:12px;color:#18181b" value="' + esc(m.contextRefs.maxImportPerRun || 1) + '" />'
          + '<span>条（仅售卖中）</span></span>';
      }

      var isLiveNoteRegenModal = Boolean(isRegenNoteSlot && !isDispatched && m.contextRefs && m.contextRefs.isReplicateModal);
      var isSimpleGen = showCarrierSwitch || isLiveNoteRegenModal;
      var simpleGenHtml = '';
      if (isSimpleGen) {
        var curStep = Math.max(1, Math.min(3, Number(m.wizStep || 1)));
        var isOrigSelected = isNoteType
          ? (curImgMode === 'reuse_set' || (!curSceneImageId && curImageEditMode !== 'bg_only'))
          : (isVideoType
            ? (curVidMode === 'reuse_main_video' || (!curSceneImageId && curImageEditMode !== 'bg_only' && curImageEditMode !== 'copy_and_bg'))
            : (curImageEditMode !== 'bg_only' || !curSceneImageId));
        var sceneCandidates = [];
        sharedLibScenes.slice().sort(function (a, b) {
          var ra = a.source === 'real_shot' ? 1 : 0;
          var rb = b.source === 'real_shot' ? 1 : 0;
          if (rb !== ra) return rb - ra;
          return (Number(b.orders || 0) * 1000 + Number(b.exposure || 0)) - (Number(a.orders || 0) * 1000 + Number(a.exposure || 0));
        }).forEach(function (sc) {
          sceneCandidates.push({
            id: sc.id,
            name: sc.name || sc.spaceType || '实拍场景',
            image: sc.image,
            fromLib: true,
            badge: Number(sc.orders || 0) > 0 ? ('出单' + sc.orders) : (sc.source === 'real_shot' ? '实拍' : ''),
          });
        });
        effectiveScenes.forEach(function (sc) {
          if (sc.image && !sceneCandidates.some(function (x) { return x.id === sc.id || x.image === sc.image; })) {
            sceneCandidates.push({
              id: sc.id,
              name: sc.scene || '本品场景',
              image: sc.image,
              fromLib: false,
              badge: '',
            });
          }
        });
        var activeSceneItem = !isOrigSelected ? sceneCandidates.find(function (x) { return x.id === curSceneImageId; }) : null;
        var origThumbImg = (targetProf && Array.isArray(targetProf.mainImages) && targetProf.mainImages[0]) || '001.jpg';
        var origSubLbl = isNoteType ? '用原图·0积分' : (isVideoType ? '复用视频' : '原图加字');
        var sceneStatusTxt = isOrigSelected
          ? ('已选：' + origSubLbl)
          : (activeSceneItem ? ('已选：' + activeSceneItem.name) : '点击下方实拍图融合换背景');

        // Build product base-image candidates from active source image set (supports switching 套图1 / 套图2 / ...) + SKU color images
        var baseImgPool = [];
        var seenBase = {};
        if (targetProf) {
          var activeSetObj = (curSourceSetId && profSets.length > 0)
            ? (profSets.find(function (s) { return s && s.id === curSourceSetId; }) || profSets[0])
            : (profSets[0] || null);
          var fallbackSetMains = (profSets[0] && Array.isArray(profSets[0].mainImages) && profSets[0].mainImages.length)
            ? profSets[0].mainImages
            : (Array.isArray(targetProf.mainImages) ? targetProf.mainImages : []);
          var baseMainsList = (activeSetObj && Array.isArray(activeSetObj.mainImages) && activeSetObj.mainImages.length)
            ? activeSetObj.mainImages
            : fallbackSetMains;
          var profImgMeta = (targetProf && targetProf.imageMeta && typeof targetProf.imageMeta === 'object') ? targetProf.imageMeta : {};
          baseMainsList.forEach(function (fn, idx) {
            if (fn && !seenBase[fn]) {
              seenBase[fn] = true;
              var mRole = (profImgMeta[fn] && profImgMeta[fn].role) || '';
              baseImgPool.push({ filename: fn, label: mRole || ('主图' + (idx + 1)), role: mRole, isPain: false });
            }
          });
          // 聚合该商品全部套图（套图1/套图2/...）及基础主图，确保换产品时可选全套所有角度主图
          profSets.forEach(function (stObj, stIdx) {
            if (!stObj || !Array.isArray(stObj.mainImages)) return;
            var setName = String(stObj.name || ('套图' + (stIdx + 1))).trim();
            stObj.mainImages.forEach(function (fn, mIdx) {
              if (fn && !seenBase[fn]) {
                seenBase[fn] = true;
                var mRole = (profImgMeta[fn] && profImgMeta[fn].role) || '';
                baseImgPool.push({ filename: fn, label: mRole || (setName + '·主图' + (mIdx + 1)), role: mRole, isPain: false });
              }
            });
          });
          (Array.isArray(targetProf.mainImages) ? targetProf.mainImages : []).forEach(function (fn, mIdx) {
            if (fn && !seenBase[fn]) {
              seenBase[fn] = true;
              var mRole = (profImgMeta[fn] && profImgMeta[fn].role) || '';
              baseImgPool.push({ filename: fn, label: mRole || ('主图' + (mIdx + 1)), role: mRole, isPain: false });
            }
          });
          var setSpecMap = (activeSetObj && activeSetObj.specImages && typeof activeSetObj.specImages === 'object') ? activeSetObj.specImages : null;
          (targetProf.specs || []).forEach(function (sp) {
            var spImg = (setSpecMap && sp && sp.color && setSpecMap[sp.color]) || (sp && sp.previewImg) || '';
            if (spImg && !seenBase[spImg]) {
              seenBase[spImg] = true;
              var spRole = (profImgMeta[spImg] && profImgMeta[spImg].role) || '';
              baseImgPool.push({ filename: spImg, label: spRole || (sp.color || 'SKU').slice(0, 6), role: spRole, isPain: false });
            }
          });
        }
        // 图文与视频额外挂载全店共享「痛点图」（损失具像化素材，绝不混入商品卡）
        if ((isNoteType || isVideoType) && sharedPainAssets.length > 0) {
          sharedPainAssets.forEach(function (pa) {
            if (pa && pa.image && !seenBase[pa.image]) {
              seenBase[pa.image] = true;
              baseImgPool.push({ filename: pa.image, label: '痛点·' + String(pa.name || pa.spaceType || '损失').slice(0, 6), role: '痛点损失', isPain: true });
            }
          });
        }
        var pickedBaseList = Array.isArray(m.wizSelectedBaseImages) ? m.wizSelectedBaseImages : [];
        pickedBaseList.forEach(function (fn, idx) {
          if (fn && !seenBase[fn]) {
            seenBase[fn] = true;
            baseImgPool.push({ filename: fn, label: idx === 0 ? '封面' : ('配图' + (idx + 1)), role: '', isPain: false });
          }
        });

        // Build topic list for Step 1 (newly generated LLM topics + existing saved product topics)
        var scStatsAll = (ui.data && ui.data.profileSceneStats) || {};
        var combinedTopics = [];
        var seenTopicKey = {};
        (Array.isArray(m.wizTopics) ? m.wizTopics : []).forEach(function (tp) {
          if (!tp || !tp.topic) return;
          var tk = tp.sceneId || tp.topic;
          if (seenTopicKey[tk]) return;
          seenTopicKey[tk] = true;
          combinedTopics.push(Object.assign({ isNew: true }, tp));
        });
        if (targetProf && Array.isArray(targetProf.sceneImages)) {
          targetProf.sceneImages.forEach(function (sc) {
            if (!sc || !sc.id) return;
            var tTxt = sc.topic || sc.scene || '';
            if (!tTxt) return;
            if (seenTopicKey[sc.id] || seenTopicKey[tTxt]) return;
            seenTopicKey[sc.id] = true;
            seenTopicKey[tTxt] = true;
            var ws = scStatsAll[targetProf.id + '::' + sc.id] || null;
            combinedTopics.push({
              sceneId: sc.id,
              topic: tTxt,
              funnelTier: sc.funnelTier || '',
              angleTag: sc.angleTag || '',
              painTrigger: sc.painTrigger || '',
              conversionHook: sc.conversionHook || '',
              sellingPoint: sc.sellingPoint || '',
              hookReason: sc.kocAngle || sc.painPoint || '',
              visualSuggestion: sc.visualSuggestion || '',
              winGpm: ws ? Number(ws.maxGpm || 0) : 0,
              isNew: false,
            });
          });
        }
        var selTopicObj = m.wizSelectedTopic || null;
        var selTopicTitle = String((selTopicObj && selTopicObj.topic) || m.wizCustomTopic || '').trim();
        var wizCopyObj = m.wizCopy || {};

        var fallbackBannerHtml = m.wizFallback
          ? '<div class="ea-wiz-fallback">'
            + '<div style="min-width:0;flex:1">'
            + '<div style="font-weight:600">当前默认大模型不可用（不用模板兜底）</div>'
            + '<div style="font-size:11px;opacity:.88;margin-top:2px">' + esc(m.wizFallback.reason || '无法连接默认模型') + '</div>'
            + '</div>'
            + (dshBridge && dshBridge.canRunAgent()
              ? '<button type="button" id="eaWizFallbackAgentBtn" class="ea-btn primary xs">转 Agent</button>'
              : '<span class="ea-tag warn">请在 DSH 中由 Agent 接管</span>')
            + '</div>'
          : '';

        var advHtml = m.showAdvanced
          ? '<div class="ea-gen-adv">'
            + '<div class="ea-meta-strip">'
            + '<div class="ea-meta-pills">'
            + '<span class="ea-meta-cmd ea-mono">' + esc(meta.cmd) + '</span>'
            + '<span class="ea-meta-skill">' + esc(meta.skill) + '</span>'
            + '</div>'
            + '<button type="button" id="eaToggleSkillRule" class="ea-meta-link">' + (m.showRule ? '收起约束' : '查看约束') + '</button>'
            + '</div>'
            + (m.showRule ? '<div class="ea-rule-box" style="font-size:12px">' + esc(meta.rule) + '</div>' : '')
            + ((m.command === 'publish_product' && !(m.contextRefs && m.contextRefs.mode === 'relist') && pubPlatNow === 'xhs')
              ? (m.contextRefs && m.contextRefs.isProductListing
                ? '<div style="font-size:11.5px;color:#52525b;background:#fff5f6;border:1px solid #fecdd3;border-radius:8px;padding:7px 10px">将通过 Ego (Lite) 打开小红书千帆发布商品页（ark.xiaohongshu.com/app-item/good/create），自动上传主图并填写标题、售价与库存上架。</div>'
                : '<div style="font-size:11.5px;color:#52525b;background:#fff5f6;border:1px solid #fecdd3;border-radius:8px;padding:7px 10px">小红书千帆网页端支持自动发布<strong>静态图文</strong>（入口：ark.xiaohongshu.com/app-note/publisher）；含实况动态效果请使用「入相册 + 发布码」手机端发。</div>')
              : '')
            + (m.chips.length > 0
              ? '<div class="ea-mem-row">'
                + m.chips.map(function (c) {
                  return '<span class="ea-mem-pill ' + esc(c.type || '') + '" title="' + esc(c.label) + '"><span>' + esc(c.label) + '</span>'
                    + '<button type="button" data-dismiss-task-chip="' + esc(c.key) + '" title="移除">×</button>'
                    + '</span>';
                }).join('')
                + '</div>'
              : '')
            + '<div class="ea-composer-tools" style="flex-wrap:wrap">' + composerToolsHtml.replace(/<button[^>]*id="eaToggleAdvGenBtn"[^>]*>.*?<\/button>/, '')
            + (!isZeroCreditReuse && curImageEditMode !== 'bg_only' && hasPlatform('douyin')
              ? '<div style="display:inline-flex;align-items:center;gap:6px;margin-left:auto"><span style="font-size:11px;color:#71717a">字效</span><div class="ea-seg" style="padding:1px">'
                + [['clean', '纯图'], ['xhs_note', '醒图'], ['douyin_punch', hasPlatform('douyin') ? '抖音字' : '醒目字'], ['douyin_pill', '红条'], ['tier_list', '排行'], ['scrapbook', '手账']].map(function (stOpt) {
                  var activeStyle = wizCopyObj.coverStyle || (m.contextRefs && m.contextRefs.coverStyle) || 'xhs_note';
                  return '<button type="button" class="ea-seg-btn sm ' + (activeStyle === stOpt[0] ? 'active' : '') + '" data-wiz-cover-style="' + stOpt[0] + '">' + stOpt[1] + '</button>';
                }).join('')
                + '</div>'
                + ((wizCopyObj.coverStyle === 'scrapbook' || (m.contextRefs && m.contextRefs.coverStyle === 'scrapbook'))
                  ? '<div class="ea-seg" style="padding:1px">'
                    + '<button type="button" class="ea-seg-btn sm ' + ((m.contextRefs && m.contextRefs.textRenderEngine === 'jimeng') ? '' : 'active') + '" data-wiz-render-engine="local" title="0 积分本地像素级无损贴手账">本地字</button>'
                    + '<button type="button" class="ea-seg-btn sm ' + ((m.contextRefs && m.contextRefs.textRenderEngine === 'jimeng') ? 'active' : '') + '" data-wiz-render-engine="jimeng" title="红鸦同款：AI直接把字/气泡/白圈与同场景融合画进图，首图自动锚定整套背景">AI手账</button>'
                    + '</div>'
                  : '')
                + '</div>'
              : '')
            + '</div>'
            + (!isZeroCreditReuse
              ? '<div style="display:flex;flex-direction:column;gap:4px">'
                + '<div style="display:flex;align-items:center;justify-content:space-between;font-size:11px;color:#71717a">'
                + '<span>生图提示词' + (m.promptHint ? (' · ' + esc(m.promptHint)) : '') + '</span>'
                + (m.promptEditedByUser ? '<span class="ea-tag ok" style="font-size:10px;padding:0 6px">已微调</span>' : '')
                + '</div>'
                + '<textarea id="eaTaskPromptInput" class="ea-input" rows="3" style="width:100%;resize:vertical;line-height:1.5" placeholder="自动拼装的提示词…">' + esc(m.prompt) + '</textarea>'
                + '</div>'
              : '')
            + '</div>'
          : '';

        // Real-time exact credit/image-count estimator (100% aligned with runner.mjs 0-credit skip lock)
        var hasCoverTxt = Boolean(String(wizCopyObj.coverLinesText || '').trim());
        var activeStyleEst = wizCopyObj.coverStyle || (m.contextRefs && m.contextRefs.coverStyle) || 'xhs_note';
        var estGenCount = 0;
        if (!isZeroCreditReuse) {
          if (isVideoType) {
            estGenCount = 1;
          } else if (isNoteType) {
            var isNoteBg = curImageEditMode === 'bg_only' || curImageEditMode === 'copy_and_bg';
            if (isNoteBg) {
              estGenCount = curImgMode === 'cover_only' ? 1 : Math.min(9, Math.max(1, pickedBaseList.length));
            } else if (activeStyleEst === 'clean') {
              estGenCount = 0;
            } else if (activeStyleEst === 'scrapbook') {
              estGenCount = Math.min(9, Math.max(1, pickedBaseList.length));
            } else if (activeStyleEst === 'tier_list') {
              estGenCount = 1;
            } else if (curImgMode === 'cover_only') {
              estGenCount = hasCoverTxt ? 1 : 0;
            } else {
              var matchSlots = (m.wizMatchResult && Array.isArray(m.wizMatchResult.slots)) ? m.wizMatchResult.slots : [];
              var innerCopyCnt = matchSlots.slice(1).filter(function (s) { return s && String(s.overlayCopy || '').trim(); }).length;
              estGenCount = (hasCoverTxt ? 1 : 0) + innerCopyCnt;
            }
          } else {
            var isCardBg = curImageEditMode === 'bg_only' || curImageEditMode === 'copy_and_bg';
            var totalCardSlots = curScope === 'first' ? 1 : Math.max(1, pickedBaseList.length);
            if (isCardBg) {
              estGenCount = totalCardSlots;
            } else if (curScope === 'first') {
              estGenCount = hasCoverTxt ? 1 : 0;
            } else {
              var fabeArr = Array.isArray(wizCopyObj.fabeSlides) ? wizCopyObj.fabeSlides : [];
              if (fabeArr.length > 0) {
                var activeCnt = 0;
                for (var fi = 0; fi < Math.min(totalCardSlots, 5); fi += 1) {
                  var fl = fabeArr[fi];
                  var hasFl = (fi === 0 && hasCoverTxt) || (fl && Array.isArray(fl.lines) && fl.lines.some(function (x) { return String(x || '').trim(); }));
                  if (hasFl) activeCnt += 1;
                }
                estGenCount = activeCnt;
              } else {
                estGenCount = hasCoverTxt ? 1 : 0;
              }
            }
          }
        }
        var isBgReplaceActive = curImageEditMode === 'bg_only' || curImageEditMode === 'copy_and_bg';
        var isAiScrapbookBtn = isNoteType && activeStyleEst === 'scrapbook' && m.contextRefs && m.contextRefs.textRenderEngine === 'jimeng';
        var primaryBtnLabel = m.launching
          ? '启动中…'
          : (isVideoType
            ? (isZeroCreditReuse ? '直出 · 0积分' : '生成视频')
            : (isAiScrapbookBtn
              ? ('AI手账 · ' + Math.max(1, pickedBaseList.length) + '张')
              : (estGenCount === 0
                ? '直出 · 0积分'
                : (!isBgReplaceActive ? ('贴字 · 0积分') : ('生图 · ' + estGenCount + '张')))));

        var activeWizMode = isZeroCreditReuse ? 'orig' : (curImageEditMode === 'bg_only' ? 'bg' : 'copy');

        // WYSIWYG Preview Workbench (Denoised): Left = Clean Stage with Frosted Floating Pills (底图/场景) + < > Arrows; Right = Borderless Inline-Editable Post + Product Switcher; Drawers collapsed by default
        var viralCaseInModal = (isNoteType && m.contextRefs && m.contextRefs.viralRefId) ? getViral(m.contextRefs.viralRefId) : null;
        var isViralNoteReplicate = Boolean(isNoteType && viralCaseInModal);
        var isLiveCaseModal = Boolean(isViralNoteReplicate && viralCaseInModal.hasLivePhoto);
        var casePreviewSlides = [];
        if (isViralNoteReplicate) {
          var rawCaseLive = Array.isArray(viralCaseInModal.liveMedia) ? viralCaseInModal.liveMedia : [];
          if (rawCaseLive.length > 0) {
            casePreviewSlides = rawCaseLive.filter(function (x) { return x && (x.image || x.video); });
          } else {
            casePreviewSlides = (Array.isArray(viralCaseInModal.images) ? viralCaseInModal.images : [])
              .filter(Boolean)
              .map(function (im) { return { image: im, video: '', isLive: false }; });
          }
        }
        var useCasePreview = isViralNoteReplicate && casePreviewSlides.length > 0;
        var pvTotalCount = useCasePreview ? casePreviewSlides.length : pickedBaseList.length;
        var safePvIdx = Math.min(Math.max(0, Number(m.wizPreviewIdx || 0)), Math.max(0, pvTotalCount - 1));
        var curCaseSlide = useCasePreview ? (casePreviewSlides[safePvIdx] || casePreviewSlides[0]) : null;
        var previewImgFile = useCasePreview
          ? ((curCaseSlide && curCaseSlide.image) || origThumbImg)
          : (pickedBaseList[safePvIdx] || origThumbImg);
        var previewCaseVideo = (useCasePreview && curCaseSlide && curCaseSlide.video) ? curCaseSlide.video : '';
        var liveEditModeModal = (m.contextRefs && m.contextRefs.liveReplicateEditMode === 'bg_only') ? 'bg_only' : 'product_only';
        var previewRatio = isVideoType ? 'aspect-ratio:9/16;max-height:340px' : (isNoteType ? 'aspect-ratio:3/4' : 'aspect-ratio:1/1');
        var parsedCoverPreview = String(wizCopyObj.coverLinesText || '').split('\n').map(function (s) { return s.trim(); }).filter(Boolean).slice(0, 2);
        var activeCoverStyle = wizCopyObj.coverStyle || (m.contextRefs && m.contextRefs.coverStyle) || 'xhs_note';
        var innerSlidePreviewText = safePvIdx > 0
          ? String(
            (Array.isArray(wizCopyObj.slideCopies) && wizCopyObj.slideCopies[safePvIdx])
            || (m.wizMatchResult && Array.isArray(m.wizMatchResult.slots) && m.wizMatchResult.slots[safePvIdx] && m.wizMatchResult.slots[safePvIdx].overlayCopy)
            || '',
          ).trim()
          : '';
        var pvLinesNow = safePvIdx === 0 ? parsedCoverPreview : (innerSlidePreviewText ? [innerSlidePreviewText] : []);
        var isCleanPreview = activeCoverStyle === 'clean';
        var isTierPreview = activeCoverStyle === 'tier_list' && safePvIdx === 0;
        var isScrapbookPreview = activeCoverStyle === 'scrapbook';
        var showCoverOverlay = !isCleanPreview && (pvLinesNow.length > 0 || isTierPreview || isScrapbookPreview) && !isZeroCreditReuse && curImageEditMode !== 'bg_only';
        var showCoverInput = !isZeroCreditReuse && curImageEditMode !== 'bg_only' && !(isNoteType && isCleanPreview);
        var pvTierPalette = [['夯', '#e82e38', '#fff'], ['顶级', '#f58220', '#fff'], ['人上人', '#f8c830', '#18181b'], ['NPC', '#64748b', '#fff'], ['拉完了', '#3f3f46', '#d4d4d8']];
        var pvTierRows = (Array.isArray(wizCopyObj.tierRows) && wizCopyObj.tierRows.length >= 3)
          ? wizCopyObj.tierRows.slice(0, 5)
          : pvTierPalette.map(function (tp, ti) { return { rank: tp[0], label: ti === 0 ? '本品实拍坐镇夯位' : (ti === 4 ? '发黄发灰避雷款' : '同品类参照档') }; });
        var effectivePvClass = isTierPreview
          ? 'tier_list'
          : (isScrapbookPreview ? 'scrapbook' : (safePvIdx > 0 && activeCoverStyle === 'tier_list' ? 'douyin_punch' : activeCoverStyle));
        var sbSummaryLast = isScrapbookPreview && pickedBaseList.length >= 3 && safePvIdx === pickedBaseList.length - 1;
        var pvOverlayInnerHtml = isTierPreview
          ? ('<div class="ea-pv-tier-hd">' + esc(pvLinesNow[0] || wizCopyObj.title || '从夯到拉排行榜') + '</div>'
            + pvTierRows.map(function (tr, ti) {
              var pal = pvTierPalette[ti] || pvTierPalette[3];
              return '<div class="ea-pv-tier-row' + (ti === 0 ? ' hero' : '') + '">'
                + '<span class="ea-pv-tier-rk" style="background:' + pal[1] + ';color:' + pal[2] + '">' + esc(tr.rank || pal[0]) + '</span>'
                + '<span class="ea-pv-tier-tx">' + esc(tr.label || '') + '</span>'
                + '</div>';
            }).join(''))
          : (isScrapbookPreview
            ? (safePvIdx === 0
              ? ('<div class="ea-pv-sb-hl">' + esc(pvLinesNow[0] || wizCopyObj.title || '真实实拍上手') + '</div>'
                + '<div class="ea-pv-sb-banner">' + esc(pvLinesNow[1] || '手账整套实拍感受') + '</div>')
              : (sbSummaryLast
                ? ('<div class="ea-pv-sb-sticky">透亮显原色 ✓<br/>全包防磕碰 ✓<br/>手感轻薄稳 ✓</div>'
                  + '<div class="ea-pv-sb-tag">' + esc(pvLinesNow[0] || '日常通勤直接套上，可以随手一试~') + '</div>')
                : ('<div class="' + (safePvIdx % 2 === 1 ? 'ea-pv-sb-cloud' : 'ea-pv-sb-tag') + '">' + esc(pvLinesNow[0] || '实拍细节自动手账标注') + '</div>')))
            : (effectivePvClass === 'douyin_pill'
              ? ('<div class="ea-pv-overlay-pill">' + esc(pvLinesNow.join(' ')) + '</div>')
              : (effectivePvClass === 'douyin_punch'
                ? pvLinesNow.map(function (ln) { return '<div class="ea-pv-overlay-punch">' + esc(ln) + '</div>'; }).join('')
                : ('<div class="ea-pv-overlay-main">' + esc(pvLinesNow[0] || '') + '</div>'
                  + (pvLinesNow[1] ? '<div class="ea-pv-overlay-sub">' + esc(pvLinesNow[1]) + '</div>' : '')))));
        var curDrawer = m.wizMediaDrawer === 'base' || m.wizMediaDrawer === 'scene' ? m.wizMediaDrawer : '';
        var allProfiles = (ui.data && Array.isArray(ui.data.baseProfiles)) ? ui.data.baseProfiles : [];
        var prodMinP = targetProf && Array.isArray(targetProf.specs) && targetProf.specs.length
          ? Math.min.apply(null, targetProf.specs.map(function (sp) { return Number(sp.price) || 999; }))
          : (targetProf ? Number(targetProf.minPrice || 0) : 0);

        var leftPreviewHtml = '<div style="display:flex;flex-direction:column">'
          + '<div class="ea-pv-stage" style="' + previewRatio + '">'
          + (previewCaseVideo
            ? '<video class="ea-auto-live" src="' + esc(videoUrl(previewCaseVideo)) + '" poster="' + esc(mediaUrl(previewImgFile)) + '" muted loop playsinline autoplay style="width:100%;height:100%;object-fit:cover;display:block"></video>'
              + '<span class="ea-case-live-badge" style="top:10px;right:10px;left:auto">◌ LIVE</span>'
            : '<img src="' + esc(mediaUrl(previewImgFile)) + '" alt="" />')
          + '<div class="ea-pv-stage-ops">'
          + (isLiveCaseModal
            ? (liveEditModeModal === 'product_only'
              ? '<button type="button" class="ea-pv-glass-btn ' + (curDrawer === 'base' ? 'active' : '') + '" data-wiz-drawer="base" title="选择替换用的装机图或裸壳图">选产品</button>'
              : '<button type="button" class="ea-pv-glass-btn ' + (curDrawer === 'scene' ? 'active' : '') + '" data-wiz-drawer="scene" title="选择替换用的背景图">选背景</button>')
            : '<button type="button" class="ea-pv-glass-btn ' + (curDrawer === 'base' ? 'active' : '') + '" data-wiz-drawer="base" title="展开/收起底图选择">底图</button>'
              + '<button type="button" class="ea-pv-glass-btn ' + (curDrawer === 'scene' ? 'active' : '') + '" data-wiz-drawer="scene" title="展开/收起场景选择">场景</button>')
          + '</div>'
          + (pvTotalCount > 1
            ? '<button type="button" id="eaWizPvPrev" class="ea-pv-nav prev" title="上一张">‹</button>'
              + '<button type="button" id="eaWizPvNext" class="ea-pv-nav next" title="下一张">›</button>'
            : '')
          + '<div id="eaWizPvOverlay" class="ea-pv-overlay ' + esc(effectivePvClass) + '" style="' + (showCoverOverlay && !isLiveCaseModal ? '' : 'display:none') + '">'
          + pvOverlayInnerHtml
          + '</div>'
          + (pvTotalCount > 0
            ? '<span class="ea-pv-counter">' + (safePvIdx + 1) + '/' + pvTotalCount + '</span>'
            : '')
          + (isLiveCaseModal && liveEditModeModal === 'product_only' && (pickedBaseList[safePvIdx] || pickedBaseList[0])
            ? '<button type="button" class="ea-pv-scene-pill" data-wiz-drawer="base" title="点击切换替换产品图"><img src="' + esc(mediaUrl(pickedBaseList[safePvIdx] || pickedBaseList[0])) + '" alt="" /><span>替换产品图</span></button>'
            : (!isOrigSelected && activeSceneItem && (!isLiveCaseModal || liveEditModeModal === 'bg_only')
              ? '<button type="button" class="ea-pv-scene-pill" data-wiz-drawer="scene" title="点击切换场景"><img src="' + esc(mediaUrl(activeSceneItem.image)) + '" alt="" /><span>' + esc(activeSceneItem.name) + '</span></button>'
              : ''))
          + '</div>'
          + '</div>';

        var cardFabeList = Array.isArray(wizCopyObj.fabeSlides) && wizCopyObj.fabeSlides.length > 0
          ? wizCopyObj.fabeSlides
          : [0, 1, 2, 3, 4].map(function (idx) {
            return { slot: idx + 1, lines: idx === 0 ? parsedCoverPreview : [] };
          });

        var buildDefaultSlideSpec = function (sIdx) {
          var isLastSum = pickedBaseList.length >= 3 && sIdx === pickedBaseList.length - 1;
          var roleTag = sIdx === 0 ? '[封面]' : (isLastSum ? '[总结]' : '[内容]');
          var spMain = (targetProf && Array.isArray(targetProf.sellingPoints) && targetProf.sellingPoints[0]) || '核心卖点';
          var spSub = (targetProf && Array.isArray(targetProf.sellingPoints) && targetProf.sellingPoints[1]) || '细节质感';
          var hlTxt = sIdx === 0
            ? (parsedCoverPreview[0] || wizCopyObj.title || '真实实拍上手')
            : (String((Array.isArray(wizCopyObj.slideCopies) && wizCopyObj.slideCopies[sIdx]) || '').trim() || (isLastSum ? '日常通勤直接套上，可以随手一试' : (spMain + '实拍细节耐看')));
          var subTxt = sIdx === 0 ? (parsedCoverPreview[1] || '真实体验实拍感受') : '';
          var styleLines = [
            '明黄色粗描边倾斜大字 + 手撕暖米白纸带副标 + 右下角☑双勾选气泡与弯箭头',
            '右上角手绘虚线花边云朵气泡 + 白色虚线回环弯箭头指向细节',
            '右上角双行水彩笔刷标签（黄绿+暖米白）+ 手绘弯箭头',
            '左侧暖黄水彩笔刷批注 + 手绘白色椭圆圈出产品细节',
            '左侧❶/❷深色圆编号暖米白步骤胶囊 + 引导弯箭头',
          ];
          var txtStyle = isLastSum
            ? '顶部奶油黄水彩纸带主标 + 左侧3条暖米白勾选清单小条与白色弯箭头'
            : (styleLines[sIdx] || styleLines[1]);
          var isDualStep = !isLastSum && sIdx === 4;
          return [
            roleTag,
            (sIdx === 0 ? '封面大字：' : '图片小字：') + hlTxt,
            subTxt ? ('封面小字：' + subTxt) : '',
            (sIdx === 0 || isDualStep) ? ('标注要点：' + spMain + ' / ' + spSub) : '',
            isLastSum ? ('总结清单：' + spMain + '；' + spSub + '；手感轻薄稳') : '',
            '文字形式：' + txtStyle,
            '配图建议：自然光真实手机随手拍质感，仅绘制以上明确给出的文案，绝不额外添加多余文字。使用绑定图片作为画面内容，按本页要求构图。',
          ].filter(Boolean).join('\n');
        };
        var curSlideSpecVal = (Array.isArray(m.wizSlideSpecs) && typeof m.wizSlideSpecs[safePvIdx] === 'string')
          ? m.wizSlideSpecs[safePvIdx]
          : buildDefaultSlideSpec(safePvIdx);
        var slideSpecBoxHtml = (isNoteType && !isZeroCreditReuse && activeCoverStyle !== 'clean')
          ? '<div style="margin-top:8px;padding-top:8px;border-top:1px solid #f4f4f5">'
            + '<div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:4px">'
            + '<span style="font-size:11px;font-weight:600;color:#52525b">P' + (safePvIdx + 1) + ' 配图文案' + (isAiScrapbookBtn ? ' · AI直绘' : ' · 结构蓝图') + '</span>'
            + (activeCoverStyle === 'scrapbook'
              ? '<div class="ea-seg" style="padding:1px">'
                + '<button type="button" class="ea-seg-btn sm ' + (!isAiScrapbookBtn ? 'active' : '') + '" data-wiz-render-engine="local">本地字</button>'
                + '<button type="button" class="ea-seg-btn sm ' + (isAiScrapbookBtn ? 'active' : '') + '" data-wiz-render-engine="jimeng">AI手账</button>'
                + '</div>'
              : '')
            + '</div>'
            + '<textarea id="eaWizSlideSpecInput" class="ea-input" rows="4" data-wiz-spec-idx="' + safePvIdx + '" style="width:100%;font-size:11px;line-height:1.5;resize:vertical;background:#fafafa">' + esc(curSlideSpecVal) + '</textarea>'
            + '</div>'
          : '';

        var rightPostHtml = '<div class="ea-pv-post">'
          + (isLiveCaseModal
            ? '<div style="display:flex;align-items:center;justify-content:space-between;gap:6px">'
              + '<span class="ea-tag sub">原实况文案保留</span>'
              + '</div>'
            : '<div style="display:flex;align-items:center;justify-content:space-between;gap:6px">'
              + '<div style="display:flex;align-items:center;gap:5px;min-width:0;overflow:hidden">'
              + (selTopicObj && selTopicObj.funnelTier ? '<span class="ea-tag ' + (selTopicObj.funnelTier === '大盘破圈' ? 'warn' : 'sub') + '">' + esc(selTopicObj.funnelTier) + '</span>' : '')
              + (selTopicObj && selTopicObj.angleTag ? '<span class="ea-tag">' + esc(selTopicObj.angleTag) + '</span>' : '')
              + (isNoteType && !isViralNoteReplicate
                ? '<button type="button" class="ea-tag ' + (curNoteType === 'organic' ? 'ok' : 'sub') + '" style="border:none;cursor:pointer" data-modal-note-type="' + (curNoteType === 'organic' ? 'cart' : 'organic') + '" title="点击一键切换：非挂车进自然流破圈 / 挂车直接带货">' + (curNoteType === 'organic' ? '非挂车破流' : '挂车带货') + '</button>'
                : '')
              + '</div>'
              + '<div style="display:flex;align-items:center;gap:4px;flex-shrink:0">'
              + (selTopicObj && selTopicObj.sceneId
                ? '<button type="button" id="eaWizEditInTopicBtn" class="ea-btn ghost xs" title="前往选题详情">改文案</button>'
                : '')
              + '<button type="button" id="eaWizGenCopyBtn" class="ea-btn ghost xs" ' + (m.wizLoadingCopy ? 'disabled' : '') + '>'
              + (m.wizLoadingCopy ? (ICONS.loader + '<span>写文案</span>') : (ICONS.refresh + '<span>重写</span>'))
              + '</button>'
              + '</div></div>')
          + (m.wizLoadingCopy
            ? '<div class="ea-empty" style="padding:28px 12px">' + ICONS.loader + ' <span style="margin-left:6px">创作文案中…</span></div>'
            : '<input id="eaWizCopyTitle" class="ea-pv-edit-title" value="' + esc(wizCopyObj.title || selTopicTitle || '') + '" placeholder="点击编辑标题…" />'
              + (showCoverInput && !isLiveCaseModal
                ? '<textarea id="eaWizCopyCover" class="ea-pv-edit-cover" rows="2" placeholder="封面大字（换行分主/副行，留空不加字·0积分）">' + esc(wizCopyObj.coverLinesText || '') + '</textarea>'
                : '')
              + (isNoteType
                ? '<textarea id="eaWizCopyBody" class="ea-pv-edit-body" rows="4" placeholder="点击编辑图文正文…">' + esc(wizCopyObj.body || '') + '</textarea>'
                  + '<input id="eaWizCopyTags" class="ea-pv-edit-tags" value="' + esc(wizCopyObj.hashtagsText || '') + '" placeholder="#话题标签（空格分隔）" />'
                : (isVideoType
                  ? '<textarea id="eaWizCopyScript" class="ea-pv-edit-body" rows="4" placeholder="点击编辑 4~10s 分镜脚本…">' + esc(wizCopyObj.script || wizCopyObj.body || '') + '</textarea>'
                    + '<input id="eaWizCopyTags" class="ea-pv-edit-tags" value="' + esc(wizCopyObj.hashtagsText || '') + '" placeholder="#话题标签（空格分隔）" />'
                  : '<div style="display:flex;flex-direction:column;gap:4px">'
                    + cardFabeList.slice(0, 5).map(function (sl, si) {
                      var ln = Array.isArray(sl && sl.lines) ? sl.lines.filter(Boolean).join(' / ') : '';
                      return '<div style="display:flex;align-items:center;gap:5px"><span class="ea-tag" style="flex-shrink:0">图' + (si + 1) + '</span>'
                        + '<input class="ea-pv-edit-meta" data-wiz-fabe-idx="' + si + '" value="' + esc(ln) + '" placeholder="图' + (si + 1) + '文案（/ 分行，留空0积分复用）" /></div>';
                    }).join('')
                    + '</div>'))
              + (allProfiles.length > 0
                ? '<div class="ea-pv-prod">'
                  + '<img src="' + esc(mediaUrl((targetProf && targetProf.mainImages && targetProf.mainImages[0]) || origThumbImg)) + '" alt="" />'
                  + '<div style="min-width:0;flex:1">'
                  + '<select id="eaWizSwitchProfileSelect" class="ea-pv-prod-sel" title="切换挂载商品">'
                  + allProfiles.map(function (ap) {
                    var apP = Array.isArray(ap.specs) && ap.specs.length
                      ? Math.min.apply(null, ap.specs.map(function (sp) { return Number(sp.price) || 999; }))
                      : Number(ap.minPrice || 0);
                    var apLbl = (ap.shortTitle || ap.title || ap.id)
                      + (apP > 0 ? (' · ¥' + apP.toFixed(1)) : '')
                      + (ap.douyinProductId ? '' : '（未上架）');
                    return '<option value="' + esc(ap.id) + '" ' + (targetProf && ap.id === targetProf.id ? 'selected' : '') + '>' + esc(apLbl) + '</option>';
                  }).join('')
                  + '</select>'
                  + '<div style="font-size:10.5px;color:#71717a">' + (prodMinP > 0 ? ('¥' + prodMinP.toFixed(1) + '起 · ') : '') + (targetProf && targetProf.douyinProductId ? ('ID ' + esc(targetProf.douyinProductId)) : '未上架（仅支持非挂车）') + '</div>'
                  + '</div></div>'
                : ''))
          + slideSpecBoxHtml
          + '</div>';

        var wysiwygHtml = '<div class="ea-wysiwyg">' + leftPreviewHtml + rightPostHtml + '</div>';

        var baseDrawerHtml = curDrawer === 'base'
          ? '<div class="ea-pv-drawer">'
            + '<div class="ea-gen-hd" style="flex-wrap:wrap">'
            + '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">'
            + '<span>底图（' + pickedBaseList.length + ' 张 · 点选增删）</span>'
            + (profSets.length > 1
              ? '<span class="ea-seg" style="padding:1px">'
                + profSets.map(function (st, si) {
                  var stVal = si === 0 ? '' : st.id;
                  var isActSt = si === 0 ? !curSourceSetId : (curSourceSetId === st.id);
                  return '<button type="button" class="ea-seg-btn sm ' + (isActSt ? 'active' : '') + '" data-wiz-pick-set="' + esc(stVal) + '">' + esc(st.name || ('套图' + (si + 1))) + '</button>';
                }).join('')
                + '</span>'
              : '')
            + '</div>'
            + '<div style="display:flex;align-items:center;gap:6px">'
            + '<button type="button" id="eaWizAutoMatchBtn" class="ea-btn xs" title="按选题与底图角色自动重配">重配</button>'
            + '<button type="button" class="ea-btn ghost xs" data-wiz-drawer="">收起</button>'
            + '</div></div>'
            + '<div class="ea-wiz-base-strip">'
            + baseImgPool.map(function (bpImg) {
              var pIdx = pickedBaseList.indexOf(bpImg.filename);
              var isPicked = pIdx >= 0;
              return '<button type="button" class="ea-base-tile ' + (isPicked ? 'active' : '') + '" data-wiz-toggle-base="' + esc(bpImg.filename) + '" title="' + esc(bpImg.label) + '">'
                + '<img src="' + esc(mediaUrl(bpImg.filename)) + '" alt="" />'
                + (isPicked ? '<span class="ea-base-idx">' + (pIdx === 0 ? '封面' : ('图' + (pIdx + 1))) + '</span>' : '')
                + '<span class="ea-base-lbl">' + esc(bpImg.label) + '</span>'
                + '</button>';
            }).join('')
            + '</div></div>'
          : '';

        var sceneDrawerHtml = curDrawer === 'scene'
          ? '<div class="ea-pv-drawer">'
            + '<div class="ea-gen-hd"><span>场景 · <span style="font-weight:400;color:#71717a">' + esc(sceneStatusTxt) + '</span></span>'
            + '<button type="button" class="ea-btn ghost xs" data-wiz-drawer="">收起</button></div>'
            + '<div class="ea-gen-strip">'
            + '<button type="button" id="eaModalUploadSceneBtn" class="ea-gen-tile upload" ' + (ui.modalSceneUploading ? 'disabled' : '') + '>'
            + (ui.modalSceneUploading ? (ICONS.loader + '<span>上传中</span>') : (ICONS.plus + '<span>上传</span>'))
            + '</button>'
            + '<button type="button" class="ea-gen-tile ' + (isOrigSelected ? 'active' : '') + '" data-modal-pick-scene="__orig__" title="不换背景，直接使用所选商品底图">'
            + '<img src="' + esc(mediaUrl(pickedBaseList[0] || origThumbImg)) + '" alt="" style="opacity:.78" />'
            + '<span class="ea-gen-tile-lbl">' + esc(origSubLbl) + '</span>'
            + '</button>'
            + sceneCandidates.map(function (sc) {
              var isActSc = !isOrigSelected && curSceneImageId === sc.id;
              return '<button type="button" class="ea-gen-tile ' + (isActSc ? 'active' : '') + '" data-modal-pick-scene="' + esc(sc.id) + '" title="' + esc(sc.name) + '">'
                + '<img src="' + esc(mediaUrl(sc.image)) + '" alt="" />'
                + (sc.badge ? '<span class="ea-gen-tile-tag">' + esc(sc.badge) + '</span>' : '')
                + '<span class="ea-gen-tile-lbl">' + esc(sc.name) + '</span>'
                + '</button>';
            }).join('')
            + '</div></div>'
          : '';

        var mediaSectionHtml = '<input id="eaModalSceneUploadInput" type="file" accept="image/*" style="display:none" />'
          + baseDrawerHtml
          + sceneDrawerHtml
          + '<div class="ea-gen-foot" style="flex-wrap:wrap;gap:8px">'
          + '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">'
          + (isLiveCaseModal
            ? (function () {
                var liveEditNow = (m.contextRefs && m.contextRefs.liveReplicateEditMode === 'bg_only') ? 'bg_only' : 'product_only';
                var liveScopeNow = (m.contextRefs && m.contextRefs.imageMode === 'cover_only') ? 'cover_only' : 'all';
                var liveModelNow = (m.contextRefs && m.contextRefs.jimengVideoModel) || 'dreamina_seedance_40_vision';
                var liveResNow = (m.contextRefs && m.contextRefs.jimengVideoResolution) || '720p';
                var liveModels = [
                  ['dreamina_seedance_40_vision', 'Seedance 2.0 Fast VIP · 0积分'],
                  ['dreamina_seedance_40_pro_vision', 'Seedance 2.0 VIP · 0积分'],
                  ['dreamina_seedance_40_mini', 'Seedance 2.0 mini'],
                  ['dreamina_seedance_45_flash', 'Seedance 2.5 Flash'],
                ];
                return '<div class="ea-seg">'
                  + '<button type="button" class="ea-seg-btn sm ' + (liveEditNow === 'product_only' ? 'active' : '') + '" data-wiz-live-edit="product_only" title="用原实况图作垫图，以本品装机图/裸壳图替换实况中的产品，原背景与文案不变">换产品</button>'
                  + '<button type="button" class="ea-seg-btn sm ' + (liveEditNow === 'bg_only' ? 'active' : '') + '" data-wiz-live-edit="bg_only" title="用原实况图作垫图，把实况中的背景换成选取的背景图，原产品与文案不变">换背景</button>'
                  + '</div>'
                  + (pvTotalCount > 1
                    ? '<div class="ea-seg">'
                      + '<button type="button" class="ea-seg-btn sm ' + (liveScopeNow === 'cover_only' ? 'active' : '') + '" data-wiz-live-scope="cover_only" title="仅编辑第 1 张封面实况">仅封面</button>'
                      + '<button type="button" class="ea-seg-btn sm ' + (liveScopeNow !== 'cover_only' ? 'active' : '') + '" data-wiz-live-scope="all" title="编辑全部 ' + pvTotalCount + ' 张实况图">全部</button>'
                      + '</div>'
                    : '')
                  + '<select id="eaWizLiveModelSelect" class="ea-select" style="height:26px;font-size:11px;padding:0 6px;width:auto" title="切换实况视频模型（VIP模型免费畅用）">'
                  + liveModels.map(function (lm) {
                    return '<option value="' + esc(lm[0]) + '" ' + (liveModelNow === lm[0] ? 'selected' : '') + '>' + esc(lm[1]) + '</option>';
                  }).join('')
                  + '</select>'
                  + '<select id="eaWizLiveResSelect" class="ea-select" style="height:26px;font-size:11px;padding:0 6px;width:auto" title="切换实况视频分辨率">'
                  + ['720p', '480p'].map(function (lr) {
                    return '<option value="' + lr + '" ' + (liveResNow === lr ? 'selected' : '') + '>' + lr.toUpperCase() + '</option>';
                  }).join('')
                  + '</select>';
              })()
            : '<div class="ea-seg">'
              + '<button type="button" class="ea-seg-btn sm ' + (activeWizMode === 'bg' ? 'active' : '') + '" data-wiz-mode="bg">换背景</button>'
              + '<button type="button" class="ea-seg-btn sm ' + (activeWizMode === 'copy' ? 'active' : '') + '" data-wiz-mode="copy">加封面字</button>'
              + ((isNoteType || isVideoType) && !isViralNoteReplicate
                ? '<button type="button" class="ea-seg-btn sm ' + (activeWizMode === 'orig' ? 'active' : '') + '" data-wiz-mode="orig">直用原图</button>'
                : '')
              + '</div>'
              + (isNoteType && !isViralNoteReplicate
                ? (function () {
                    var liveOn = !!(m.contextRefs && m.contextRefs.enableLivePhoto);
                    var liveModeNow = (m.contextRefs && m.contextRefs.livePhotoMode === 'ai') ? 'ai' : 'free';
                    var liveEditNow = (m.contextRefs && m.contextRefs.liveReplicateEditMode === 'bg_only') ? 'bg_only' : 'product_only';
                    return '<button type="button" class="ea-btn xs ' + (liveOn ? 'primary' : '') + '" data-wiz-live-toggle="1" title="将配图生成 Apple 实况图（支持免费微动效或 AI 转 Live，导出 .mov + .pvt.zip）">'
                      + (liveOn ? '◌ 实况 ✓' : '◌ 实况')
                      + '</button>'
                      + (liveOn
                        ? '<div class="ea-seg">'
                          + '<button type="button" class="ea-seg-btn sm ' + (liveModeNow === 'free' ? 'active' : '') + '" data-wiz-live-mode="free" title="免费转 Live：0 积分本地微动效">免费</button>'
                          + '<button type="button" class="ea-seg-btn sm ' + (liveModeNow === 'ai' ? 'active' : '') + '" data-wiz-live-mode="ai" title="AI 转 Live：即梦自然动态实况图">AI</button>'
                          + '</div>'
                          + (liveModeNow === 'ai'
                            ? '<div class="ea-seg">'
                              + '<button type="button" class="ea-seg-btn sm ' + (liveEditNow === 'product_only' ? 'active' : '') + '" data-wiz-live-edit="product_only" title="用原实况图作垫图，以本品装机图/裸壳图替换实况中的产品，原背景与文案不变">换产品</button>'
                              + '<button type="button" class="ea-seg-btn sm ' + (liveEditNow === 'bg_only' ? 'active' : '') + '" data-wiz-live-edit="bg_only" title="用原实况图作垫图，把实况中的背景换成选取的背景图，原产品与文案不变">换背景</button>'
                              + '</div>'
                            : '')
                        : '');
                  })()
                : '')
              + '<button type="button" id="eaToggleAdvGenBtn" class="ea-btn ghost xs" style="color:#71717a">' + (m.showAdvanced ? '收起' : '高级 ▾') + '</button>')
          + '</div>'
          + '<button type="button" id="eaStartTaskBtn" class="ea-composer-send" ' + (m.launching || m.wizLoadingCopy ? 'disabled' : '') + '>'
          + (m.launching ? ICONS.loader : ICONS.sparkles)
          + '<span>' + esc(isLiveCaseModal ? ('复刻 · ' + ((m.contextRefs && m.contextRefs.imageMode === 'cover_only') ? '1张实况' : (pvTotalCount + '张实况'))) : primaryBtnLabel) + '</span></button>'
          + '</div>'
          + (isLiveCaseModal ? '' : advHtml);

        if (m.contextRefs && m.contextRefs.isReplicateModal) {
          var repSlides = Array.isArray(m.wizReplicateSlides) ? m.wizReplicateSlides : [];
          var repIdx = Math.min(Math.max(0, Number(m.wizPreviewIdx || 0)), Math.max(0, repSlides.length - 1));
          var curRepSlide = repSlides[repIdx] || null;
          var repOutMode = (isNoteType && m.contextRefs.replicateOutputMode === 'copy') ? 'copy' : 'live';
          var isRepCopyMode = isNoteType && repOutMode === 'copy';
          if (isRepCopyMode && !ui.llmMeta && !ui.llmMetaLoading) ensureLlmMeta();
          var repEditAction = (m.contextRefs.liveReplicateEditMode === 'bg_only' || m.contextRefs.liveReplicateEditMode === 'hand_only')
            ? m.contextRefs.liveReplicateEditMode
            : 'product_only';
          var repCanPlayVid = Boolean(curRepSlide && curRepSlide.video);
          var repShowVid = repCanPlayVid;
          var repHeroImg = (curRepSlide && curRepSlide.image) || '';
          var repStageRatio = 'aspect-ratio:3/4';
          var globalMcRep = (ui.data && ui.data.modelConfig) || {};
          var repLiveModelNow = m.contextRefs.jimengVideoModel || globalMcRep.videoModel || 'dreamina_seedance_40_vision';
          var repLiveResNow = m.contextRefs.jimengVideoResolution || globalMcRep.videoResolution || '720p';
          var repLiveModels = [
            ['dreamina_seedance_40_vision', 'Seedance 2.0 Fast VIP · 0积分'],
            ['dreamina_seedance_40_pro_vision', 'Seedance 2.0 VIP · 0积分'],
            ['dreamina_seedance_40_mini', 'Seedance 2.0 mini'],
            ['dreamina_seedance_45_flash', 'Seedance 2.5 Flash'],
          ];
          var curProdRefImg = pickedBaseList[0] || (baseImgPool[0] && baseImgPool[0].filename) || '';

          var repLeftHtml = '<div style="display:flex;flex-direction:column;gap:10px;min-width:0">'
            + '<div class="ea-rep-stage" style="' + repStageRatio + '">'
            + (repShowVid
              ? '<video class="ea-auto-live" src="' + esc(videoUrl(curRepSlide.video)) + '" ' + (repHeroImg ? ('poster="' + esc(mediaUrl(repHeroImg)) + '"') : '') + ' muted loop playsinline autoplay controls></video>'
              : (repHeroImg
                ? '<img src="' + esc(mediaUrl(repHeroImg)) + '" alt="" />'
                : '<div class="ea-hero-empty" style="position:absolute;inset:0"><span>暂无素材</span><button type="button" id="eaRepImportBtnHero" class="ea-btn primary xs">导入</button></div>'))
            + (repCanPlayVid ? '<span class="ea-case-live-badge">' + (isVideoType ? '▶ 视频' : '◌ LIVE') + '</span>' : '')
            + (repSlides.length > 0
              ? '<div class="ea-rep-stage-ops">'
                + '<button type="button" id="eaRepReplaceBtn" class="ea-btn xs" title="替换当前张的图片或视频">' + ICONS.upload + '<span>替换</span></button>'
                + '<button type="button" id="eaRepDeleteBtn" class="ea-btn xs" title="删除当前张">' + ICONS.trash + '<span>删除</span></button>'
                + '</div>'
              : '')
            + (repSlides.length > 1
              ? '<button type="button" id="eaWizPvPrev" class="ea-pv-nav prev" title="上一张">‹</button>'
                + '<button type="button" id="eaWizPvNext" class="ea-pv-nav next" title="下一张">›</button>'
              : '')
            + (repSlides.length > 0
              ? '<span class="ea-hero-badge" style="z-index:4">' + (repIdx + 1) + ' / ' + repSlides.length + (curRepSlide && curRepSlide.selected ? ' · 已勾选' : ' · 原样') + '</span>'
              : '')
            + '</div>'
            + '<div style="display:flex;align-items:center;justify-content:space-between;font-size:11px;color:#71717a">'
            + '<span>勾选要复刻的张数（未勾选保持原样）</span>'
            + '<span>已选 ' + repSlides.filter(function (s) { return s && s.selected; }).length + '/' + repSlides.length + '</span>'
            + '</div>'
            + '<div class="ea-rep-strip">'
            + repSlides.map(function (sl, si) {
              var isSel = Boolean(sl && sl.selected);
              var thumbImg = (sl && sl.image) ? mediaUrl(sl.image) : '';
              return '<div class="ea-rep-thumb ' + (si === repIdx ? 'active' : '') + '" data-rep-select-idx="' + si + '">'
                + '<button type="button" class="ea-rep-check ' + (isSel ? 'checked' : '') + '" data-rep-toggle-check="' + si + '" title="' + (isSel ? '取消勾选（保持原样）' : '勾选此张参与复刻') + '">' + (isSel ? '✓' : '') + '</button>'
                + (thumbImg
                  ? '<img src="' + esc(thumbImg) + '" alt="" />'
                  : '<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;font-size:10px;color:#71717a;background:#e4e4e7">视频</div>')
                + (sl && sl.video ? '<span class="ea-case-live-badge" style="top:auto;bottom:3px;left:3px;font-size:8px;padding:1px 4px">LIVE</span>' : '')
                + '</div>';
            }).join('')
            + (repSlides.length < 9
              ? '<button type="button" id="eaRepImportBtn" class="ea-rep-thumb-add" title="导入图片或实况视频(.mp4/.mov)">' + ICONS.plus + '<span>导入</span></button>'
              : '')
            + '</div>'
            + '<input id="eaRepImportInput" type="file" accept="image/*,video/*" multiple style="display:none" />'
            + '<input id="eaRepReplaceInput" type="file" accept="image/*,video/*" style="display:none" />'
            + '</div>';

          var repActionContextHtml = '';
          if (repEditAction === 'product_only') {
            var prodCandidates = baseImgPool.filter(function (b) { return !b.isPain; });
            var activeProdList = pickedBaseList.length > 0 ? pickedBaseList : (curProdRefImg ? [curProdRefImg] : []);
            repActionContextHtml = '<div style="display:flex;flex-direction:column;gap:6px">'
              + '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px">'
              + '<label style="font-size:11px;color:#71717a">选择替换产品图（可多选不同角度防失真 · 含全部套图主图）</label>'
              + '<span style="font-size:11px;color:#52525b;font-weight:600">已选 ' + activeProdList.length + '/6 张</span>'
              + '</div>'
              + '<div class="ea-rep-strip">'
              + prodCandidates.map(function (b) {
                var selIdx = activeProdList.indexOf(b.filename);
                var isAct = selIdx >= 0;
                return '<button type="button" class="ea-rep-ref-tile ' + (isAct ? 'active' : '') + '" data-rep-pick-prod="' + esc(b.filename) + '" title="' + esc(b.label) + (isAct ? '（已选，点击取消）' : '（点击加入多角度参考）') + '">'
                  + '<img src="' + esc(mediaUrl(b.filename)) + '" alt="" />'
                  + (isAct ? '<span class="ea-rep-prod-idx">' + (selIdx + 1) + '</span>' : '')
                  + '</button>';
              }).join('')
              + '</div></div>';
          } else if (repEditAction === 'bg_only') {
            repActionContextHtml = '<div style="display:flex;flex-direction:column;gap:6px">'
              + '<label style="font-size:11px;color:#71717a">选择替换背景图（悬停右上角 × 可删除）</label>'
              + '<div class="ea-rep-strip">'
              + sceneCandidates.slice(0, 16).map(function (sc) {
                var isActSc = !isOrigSelected && curSceneImageId === sc.id;
                return '<div class="ea-rep-ref-wrap">'
                  + '<button type="button" class="ea-rep-ref-tile ' + (isActSc ? 'active' : '') + '" data-modal-pick-scene="' + esc(sc.id) + '" title="' + esc(sc.name) + '">'
                  + '<img src="' + esc(mediaUrl(sc.image)) + '" alt="" />'
                  + '</button>'
                  + '<button type="button" class="ea-rep-ref-del" data-del-bg-ref="' + esc(sc.id) + '" data-del-bg-lib="' + (sc.fromLib ? '1' : '0') + '" title="删除该背景参考图">×</button>'
                  + '</div>';
              }).join('')
              + '<button type="button" id="eaModalUploadSceneBtn" class="ea-rep-ref-tile import-tile" ' + (ui.modalSceneUploading ? 'disabled' : '') + ' title="导入背景参考图">'
              + '<span style="font-size:16px;font-weight:400;line-height:1">' + (ui.modalSceneUploading ? '…' : '+') + '</span>'
              + '<span>' + (ui.modalSceneUploading ? '导入中' : '导入') + '</span>'
              + '</button>'
              + '</div>'
              + '<input id="eaModalSceneUploadInput" type="file" accept="image/*" style="display:none" />'
              + '</div>';
          } else if (repEditAction === 'hand_only') {
            var curHandId = (m.contextRefs && m.contextRefs.handImageId) || (sharedHandAssets[0] && sharedHandAssets[0].id) || '';
            repActionContextHtml = '<div style="display:flex;flex-direction:column;gap:6px">'
              + '<label style="font-size:11px;color:#71717a">选择手模参考图（仅替换画面中的手，悬停右上角 × 可删除）</label>'
              + '<div class="ea-rep-strip">'
              + sharedHandAssets.slice(0, 16).map(function (hd) {
                var isActHd = curHandId === hd.id;
                return '<div class="ea-rep-ref-wrap">'
                  + '<button type="button" class="ea-rep-ref-tile ' + (isActHd ? 'active' : '') + '" data-modal-pick-hand="' + esc(hd.id) + '" title="' + esc(hd.name || '手模参考') + '">'
                  + '<img src="' + esc(mediaUrl(hd.image)) + '" alt="" />'
                  + '</button>'
                  + '<button type="button" class="ea-rep-ref-del" data-del-hand-ref="' + esc(hd.id) + '" title="删除该手模参考图">×</button>'
                  + '</div>';
              }).join('')
              + '<button type="button" id="eaModalUploadHandBtn" class="ea-rep-ref-tile import-tile" ' + (ui.modalHandUploading ? 'disabled' : '') + ' title="导入手模参考图">'
              + '<span style="font-size:16px;font-weight:400;line-height:1">' + (ui.modalHandUploading ? '…' : '+') + '</span>'
              + '<span>' + (ui.modalHandUploading ? '导入中' : '导入') + '</span>'
              + '</button>'
              + '</div>'
              + '<input id="eaModalHandUploadInput" type="file" accept="image/*" style="display:none" />'
              + '</div>';
          }

          var repModelRowHtml = '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">'
            + '<select id="eaWizLiveModelSelect" class="ea-select" style="height:28px;font-size:11px;padding:0 6px;width:auto;max-width:210px" title="切换实况视频模型（VIP模型免费畅用）">'
            + repLiveModels.map(function (lm) {
              return '<option value="' + esc(lm[0]) + '" ' + (repLiveModelNow === lm[0] ? 'selected' : '') + '>' + esc(lm[1]) + '</option>';
            }).join('')
            + '</select>'
            + '<select id="eaWizLiveResSelect" class="ea-select" style="height:28px;font-size:11px;padding:0 6px;width:auto" title="切换实况视频分辨率">'
            + ['720p', '480p'].map(function (lr) {
              return '<option value="' + lr + '" ' + (repLiveResNow === lr ? 'selected' : '') + '>' + lr.toUpperCase() + '</option>';
            }).join('')
            + '</select>'
            + '</div>';

          var repNoteTypeNow = (m.contextRefs && m.contextRefs.noteType === 'organic') ? 'organic' : 'cart';
          var repStyleBadge = repNoteTypeNow === 'organic' ? 'KOC 好物分享' : 'KOL 好物推荐';
          var wizFlashAll = ui.aiPolishFlash === 'wizard:all';
          var wizTitleStr = String(wizCopyObj.title || '');
          var repRightCopyHtml = isCardType
            ? ('<div><label style="display:block;font-size:11px;color:#71717a;margin-bottom:4px">商品卡标题</label>'
              + '<input id="eaWizCopyTitle" type="text" class="ea-input" style="width:100%" value="' + esc(wizTitleStr) + '" placeholder="点击编辑商品卡标题…" /></div>'
              + '<div><label style="display:block;font-size:11px;color:#71717a;margin-bottom:4px">核心卖点</label>'
              + '<textarea id="eaWizCopyBody" rows="2" class="ea-textarea" style="width:100%" placeholder="核心卖点（可选）…">' + esc(wizCopyObj.body || '') + '</textarea></div>')
            : ('<div><label style="display:block;font-size:11px;color:#71717a;margin-bottom:4px">' + (isVideoType ? '视频标题' : '图文标题（≤20 字）') + '</label>'
              + '<div class="ea-ai-input-wrap">'
              + '<input id="eaWizCopyTitle" type="text" ' + (isNoteType ? 'maxlength="20"' : '') + ' class="ea-input ' + ((wizFlashAll || ui.aiPolishFlash === 'wizard:title') ? 'ea-ai-flash' : '') + '" style="width:100%;padding-right:' + (isNoteType ? '80px' : '38px') + '" value="' + esc(wizTitleStr) + '" placeholder="点击编辑标题…" />'
              + '<span class="ea-ai-input-tools">'
              + (isNoteType ? '<span id="eaWizTitleCount" class="ea-ai-char-cnt ' + (wizTitleStr.length > 20 ? 'over' : '') + '">' + wizTitleStr.length + '/20</span>' : '')
              + '<button type="button" class="ea-ai-orb-btn" data-ai-polish-scope="wizard" data-ai-polish-field="title" ' + (ui.aiPolishLoading ? 'disabled' : '') + ' title="AI 润色标题（≤20字 · ' + repStyleBadge + '）">' + (ui.aiPolishLoading === 'wizard:title' ? ICONS.loader : 'AI') + '</button>'
              + '</span></div></div>'
              + '<div><label style="display:block;font-size:11px;color:#71717a;margin-bottom:4px">' + (isVideoType ? '视频运镜 / 文案' : '图文正文') + '</label>'
              + '<div class="ea-ai-input-wrap">'
              + '<textarea id="eaWizCopyBody" rows="3" class="ea-textarea ' + ((wizFlashAll || ui.aiPolishFlash === 'wizard:body') ? 'ea-ai-flash' : '') + '" style="width:100%;padding-right:38px;padding-bottom:30px" placeholder="' + (isVideoType ? '输入运镜或口播文案…' : '点击编辑正文…') + '">' + esc(wizCopyObj.body || '') + '</textarea>'
              + '<span class="ea-ai-input-tools ta">'
              + '<button type="button" class="ea-ai-orb-btn" data-ai-polish-scope="wizard" data-ai-polish-field="body" ' + (ui.aiPolishLoading ? 'disabled' : '') + ' title="AI 润色正文（' + repStyleBadge + '）">' + (ui.aiPolishLoading === 'wizard:body' ? ICONS.loader : 'AI') + '</button>'
              + '</span></div></div>'
              + '<div><label style="display:block;font-size:11px;color:#71717a;margin-bottom:4px">话题标签</label>'
              + '<div class="ea-ai-input-wrap">'
              + '<input id="eaWizCopyTags" type="text" class="ea-input ' + ((wizFlashAll || ui.aiPolishFlash === 'wizard:hashtags') ? 'ea-ai-flash' : '') + '" style="width:100%;padding-right:38px" value="' + esc(wizCopyObj.hashtagsText || '') + '" placeholder="#话题标签（空格分隔）" />'
              + '<span class="ea-ai-input-tools">'
              + '<button type="button" class="ea-ai-orb-btn" data-ai-polish-scope="wizard" data-ai-polish-field="hashtags" ' + (ui.aiPolishLoading ? 'disabled' : '') + ' title="AI 润色话题标签">' + (ui.aiPolishLoading === 'wizard:hashtags' ? ICONS.loader : 'AI') + '</button>'
              + '</span></div></div>');

          var llmModelsList = (ui.llmMeta && Array.isArray(ui.llmMeta.models) && ui.llmMeta.models.length > 0)
            ? ui.llmMeta.models
            : [{ key: '', label: ui.llmMetaLoading ? '加载模型中…' : '当前默认模型' }];
          var llmThinkingList = (ui.llmMeta && Array.isArray(ui.llmMeta.thinkingLevels) && ui.llmMeta.thinkingLevels.length > 0)
            ? ui.llmMeta.thinkingLevels
            : [
              { id: 'auto', label: '默认思考' },
              { id: 'none', label: '关闭思考' },
              { id: 'low', label: '低思考' },
              { id: 'medium', label: '中思考' },
              { id: 'high', label: '高思考' },
            ];
          var copyModelKeyNow = (m.contextRefs && m.contextRefs.copyModelKey) || globalMcRep.copyModelKey || (llmModelsList[0] && llmModelsList[0].key) || '';
          var copyThinkingNow = (m.contextRefs && m.contextRefs.copyThinkingLevel) || globalMcRep.copyThinkingLevel || 'auto';

          var repBottomBlockHtml = isRepCopyMode
            ? '<div style="border-top:1px solid #f4f4f5;padding-top:10px;display:flex;flex-direction:column;gap:8px">'
              + '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">'
              + '<span class="ea-tag ' + (repNoteTypeNow === 'organic' ? 'ok' : 'sub') + '" style="font-size:11px">' + (repNoteTypeNow === 'organic' ? '非挂车 · KOC 好物分享' : '挂车 · KOL 好物推荐') + '</span>'
              + '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">'
              + '<select id="eaWizCopyModelSelect" class="ea-select" style="height:28px;font-size:11px;padding:0 6px;width:auto;max-width:210px" title="选择文案生成模型">'
              + llmModelsList.map(function (lm) {
                return '<option value="' + esc(lm.key || '') + '" ' + (copyModelKeyNow === (lm.key || '') ? 'selected' : '') + '>' + esc(lm.label || lm.model || '当前默认模型') + '</option>';
              }).join('')
              + '</select>'
              + '<select id="eaWizCopyThinkingSelect" class="ea-select" style="height:28px;font-size:11px;padding:0 6px;width:auto" title="选择思考档位">'
              + llmThinkingList.map(function (tl) {
                return '<option value="' + esc(tl.id) + '" ' + (copyThinkingNow === tl.id ? 'selected' : '') + '>' + esc(tl.label) + '</option>';
              }).join('')
              + '</select>'
              + '</div></div>'
              + '<div style="font-size:11px;color:#71717a;line-height:1.5">保持原选题与中心思想不变，口语润色标题、正文与话题；点击右上角「生成」一次生成全套新文案，或点各栏右上角 ✨ 单独优化。</div>'
              + '</div>'
            : '<div style="border-top:1px solid #f4f4f5;padding-top:10px;display:flex;flex-direction:column;gap:10px">'
              + '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">'
              + '<div class="ea-seg">'
              + '<button type="button" class="ea-seg-btn sm ' + (repEditAction === 'product_only' ? 'active' : '') + '" data-wiz-live-edit="product_only">换产品</button>'
              + '<button type="button" class="ea-seg-btn sm ' + (repEditAction === 'bg_only' ? 'active' : '') + '" data-wiz-live-edit="bg_only">换背景</button>'
              + '<button type="button" class="ea-seg-btn sm ' + (repEditAction === 'hand_only' ? 'active' : '') + '" data-wiz-live-edit="hand_only">换手模</button>'
              + '</div>'
              + repModelRowHtml
              + '</div>'
              + repActionContextHtml
              + '</div>';

          var repRightHtml = '<div style="display:flex;flex-direction:column;gap:11px;min-width:0">'
            + repRightCopyHtml
            + (allProfiles.length > 0
              ? '<div class="ea-pv-prod">'
                + '<img src="' + esc(mediaUrl((targetProf && targetProf.mainImages && targetProf.mainImages[0]) || origThumbImg)) + '" alt="" />'
                + '<div style="min-width:0;flex:1">'
                + '<select id="eaWizSwitchProfileSelect" class="ea-pv-prod-sel" title="切换关联商品">'
                + allProfiles.map(function (ap) {
                  var apP = Array.isArray(ap.specs) && ap.specs.length
                    ? Math.min.apply(null, ap.specs.map(function (sp) { return Number(sp.price) || 999; }))
                    : Number(ap.minPrice || 0);
                  var apLbl = (ap.shortTitle || ap.title || ap.id) + (apP > 0 ? (' · ¥' + apP.toFixed(1)) : '');
                  return '<option value="' + esc(ap.id) + '" ' + (targetProf && ap.id === targetProf.id ? 'selected' : '') + '>' + esc(apLbl) + '</option>';
                }).join('')
                + '</select>'
                + '</div></div>'
              : '')
            + repBottomBlockHtml
            + '</div>';

          simpleGenHtml = '<div class="ea-rep-grid">' + repLeftHtml + repRightHtml + '</div>';
        } else {
          simpleGenHtml = fallbackBannerHtml + wysiwygHtml + mediaSectionHtml;
        }
      }

      var isRepModalHead = Boolean(isSimpleGen && m.contextRefs && m.contextRefs.isReplicateModal);
      var isRepCopyModeHead = Boolean(isRepModalHead && isNoteType && m.contextRefs && m.contextRefs.replicateOutputMode === 'copy');
      var repCheckedCntHead = isRepModalHead && Array.isArray(m.wizReplicateSlides)
        ? m.wizReplicateSlides.filter(function (s) { return s && s.selected; }).length
        : 0;

      return '<div id="eaTaskBackdrop" class="ea-backdrop">'
        + '<div class="ea-modal" style="' + (isRepModalHead ? 'max-width:860px' : '') + '">'
        + '<div class="ea-modal-head">'
        + '<div style="display:flex;align-items:center;gap:10px;min-width:0;flex-wrap:wrap">'
        + '<div style="display:flex;align-items:center;gap:8px;min-width:0">'
        + (isSimpleGen ? ICONS.sparkles : ICONS.bot)
        + '<span class="ea-modal-title">' + esc(isLiveNoteRegenModal ? ('重生成 Live · 第' + (Number(m.contextRefs.slotIndex || 0) + 1) + '张') : (isRepModalHead ? '造 Live' : (isSimpleGen ? '生成' : m.heading))) + '</span>'
        + '</div>'
        + (isRepModalHead
          ? (isNoteType && !isLiveNoteRegenModal
              ? '<span class="ea-seg" style="padding:2px">'
                + '<button type="button" class="ea-seg-btn sm ' + (((m.contextRefs && m.contextRefs.noteType) || 'cart') !== 'organic' ? 'active' : '') + '" data-modal-note-type="cart">挂车</button>'
                + '<button type="button" class="ea-seg-btn sm ' + ((m.contextRefs && m.contextRefs.noteType) === 'organic' ? 'active' : '') + '" data-modal-note-type="organic">非挂车</button>'
                + '</span>'
              : '')
            + (isNoteType && !isLiveNoteRegenModal
              ? '<span class="ea-seg" style="padding:2px" title="唯一生产入口：造 Live（换产品/换背景/换手模）或 AI 润色文案">'
                + '<button type="button" class="ea-seg-btn sm ' + (((m.contextRefs && m.contextRefs.replicateOutputMode) || 'live') !== 'copy' ? 'active' : '') + '" data-rep-out-mode="live">造 Live</button>'
                + '<button type="button" class="ea-seg-btn sm ' + ((m.contextRefs && m.contextRefs.replicateOutputMode) === 'copy' ? 'active' : '') + '" data-rep-out-mode="copy">文案</button>'
                + '</span>'
              : '')
          : (showCarrierSwitch
            ? '<span class="ea-seg" style="padding:2px">'
              + '<button type="button" class="ea-seg-btn ' + (!isNoteType && !isVideoType ? 'active' : '') + '" data-modal-gen-type="card">商品卡</button>'
              + '<button type="button" class="ea-seg-btn ' + (isNoteType ? 'active' : '') + '" data-modal-gen-type="note">图文</button>'
              + '<button type="button" class="ea-seg-btn ' + (isVideoType ? 'active' : '') + '" data-modal-gen-type="video">视频</button>'
              + '</span>'
              + (isNoteType
                ? '<span class="ea-seg" style="padding:2px">'
                  + '<button type="button" class="ea-seg-btn sm ' + (((m.contextRefs && m.contextRefs.noteType) || 'cart') !== 'organic' ? 'active' : '') + '" data-modal-note-type="cart">挂车</button>'
                  + '<button type="button" class="ea-seg-btn sm ' + ((m.contextRefs && m.contextRefs.noteType) === 'organic' ? 'active' : '') + '" data-modal-note-type="organic">非挂车</button>'
                  + '</span>'
                : '')
              + (isVideoType
                ? '<span class="ea-seg" style="padding:2px">'
                  + [5, 8, 10].map(function (sec) {
                    return '<button type="button" class="ea-seg-btn sm ea-mono ' + (curVidDur === sec ? 'active' : '') + '" data-modal-vid-dur="' + sec + '">' + sec + 's</button>';
                  }).join('')
                  + '</span>'
                : '')
            : ((m.command === 'publish_product' && !(m.contextRefs && m.contextRefs.mode === 'relist') && !isDispatched)
              ? (pubPlatIds.length > 0
                ? '<span class="ea-seg" style="padding:2px" title="选择发布平台（按已装平台声明的能力）">'
                  + pubPlatIds.map(function (pid) {
                    return '<button type="button" class="ea-seg-btn sm ' + (pubPlatNow === pid ? 'active' : '') + '" data-modal-pub-platform="' + esc(pid) + '">' + esc(platformLabelOf(ui.data, pid)) + '</button>';
                  }).join('')
                  + '</span>'
                : '')
                + (m.badge ? '<span class="ea-tag" style="font-size:11px;max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(m.badge) + '</span>' : '')
              : ((m.command === 'fetch_metrics' && m.contextRefs && m.contextRefs.mode === 'sync_products' && !isDispatched)
                ? (syncPlatIds.length > 0
                  ? '<span class="ea-seg" style="padding:2px" title="选择同步店铺平台（按已装平台声明的能力）">'
                    + syncPlatIds.map(function (pid) {
                      return '<button type="button" class="ea-seg-btn sm ' + (syncPlatNow === pid ? 'active' : '') + '" data-modal-sync-platform="' + esc(pid) + '">' + esc(platformLabelOf(ui.data, pid)) + '</button>';
                    }).join('')
                    + '</span>'
                  : '')
                  + (m.badge ? '<span class="ea-tag" style="font-size:11px;max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(m.badge) + '</span>' : '')
                : (m.badge ? '<span class="ea-tag" style="font-size:11px;max-width:340px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(m.badge) + '</span>' : '')))))
        + '</div>'
        + '<div style="display:flex;align-items:center;gap:10px;flex-shrink:0">'
        + (isRepModalHead
          ? '<button type="button" id="eaStartTaskBtn" class="ea-btn ea-btn-red" ' + (m.launching || (isRepCopyModeHead ? Boolean(ui.aiPolishLoading) : (!isLiveNoteRegenModal && repCheckedCntHead === 0)) ? 'disabled' : '') + '>'
            + ((m.launching || (isRepCopyModeHead && ui.aiPolishLoading === 'wizard:all')) ? ICONS.loader : '')
            + '<span>' + (isRepCopyModeHead ? (ui.aiPolishLoading === 'wizard:all' ? '生成中' : '生成') : (isLiveNoteRegenModal ? '重生成' : (repCheckedCntHead > 0 ? ('生成 · ' + repCheckedCntHead + '张') : '生成'))) + '</span></button>'
          : credBadge)
        + '<button type="button" id="eaCloseTaskModal" class="ea-btn ghost xs" title="关闭">' + ICONS.x + '</button>'
        + '</div>'
        + '</div>'

        + '<div class="ea-modal-body">'
        + (!isDispatched
          ? (isSimpleGen ? simpleGenHtml : (
            // Subtle 1-line meta strip (AGENTS.md §1.2)
            '<div class="ea-meta-strip">'
            + '<div class="ea-meta-pills">'
            + '<span class="ea-meta-cmd ea-mono">' + esc(meta.cmd) + '</span>'
            + '<span class="ea-meta-skill">' + esc(meta.skill) + '</span>'
            + '</div>'
            + '<button type="button" id="eaToggleSkillRule" class="ea-meta-link">' + (m.showRule ? '收起约束' : '查看约束') + '</button>'
            + '</div>'
            + (m.showRule ? '<div class="ea-rule-box" style="font-size:12px">' + esc(meta.rule) + '</div>' : '')
            + ((m.command === 'publish_product' && !(m.contextRefs && m.contextRefs.mode === 'relist') && pubPlatNow === 'xhs')
              ? (m.contextRefs && m.contextRefs.isProductListing
                ? '<div style="font-size:11.5px;color:#52525b;background:#fff5f6;border:1px solid #fecdd3;border-radius:8px;padding:7px 10px">将通过 Ego (Lite) 打开小红书千帆发布商品页（ark.xiaohongshu.com/app-item/good/create），自动上传主图并填写标题、售价与库存上架。</div>'
                : '<div style="font-size:11.5px;color:#52525b;background:#fff5f6;border:1px solid #fecdd3;border-radius:8px;padding:7px 10px">小红书千帆网页端支持自动发布<strong>静态图文</strong>（入口：ark.xiaohongshu.com/app-note/publisher）；含实况动态效果请使用「入相册 + 发布码」手机端发。</div>')
              : '')

            // Clean standalone single-line memory pills row
            + (m.chips.length > 0
              ? '<div class="ea-mem-row">'
                + m.chips.map(function (c) {
                  return '<span class="ea-mem-pill ' + esc(c.type || '') + '" title="' + esc(c.label) + '"><span>' + esc(c.label) + '</span>'
                    + '<button type="button" data-dismiss-task-chip="' + esc(c.key) + '" title="移除">×</button>'
                    + '</span>';
                }).join('')
                + '</div>'
              : '')

            // DSH-style Multi-line Composer Card (shows actual Jimeng prompt for inspect/tweak, collapses cleanly in 0-credit reuse mode)
            + '<div class="ea-composer">'
            + (isZeroCreditReuse
              ? '<div style="padding:10px 14px 4px;font-size:12px;color:#71717a;display:flex;align-items:center;justify-content:space-between;gap:8px">'
                + '<span>当前为本地复用模式（0 积分），无需生图提示词；可直接选择下方套图/挂载模式后点击「执行」。</span>'
                + '</div>'
              : ((isGenImage && m.promptHint
                ? '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 12px 0;font-size:11px;color:#71717a">'
                  + '<span>生图/视频提示词（可直接检查或微调）· ' + esc(m.promptHint) + '</span>'
                  + (m.promptEditedByUser ? '<span class="ea-tag ok" style="font-size:10px;padding:0 6px">已微调</span>' : '')
                  + '</div>'
                : '')
                + '<textarea id="eaTaskPromptInput" class="ea-composer-input" rows="' + (isGenImage ? '3' : '2') + '" placeholder="' + (isGenImage ? '实际生成提示词将自动加载于此，可直接检查或微调…' : '输入具体要求或补充方向…') + '">' + esc(m.prompt) + '</textarea>'))
            + '<div class="ea-composer-bar">'
            + '<div class="ea-composer-tools">' + composerToolsHtml + '</div>'
            + '<div class="ea-composer-right">'
            + '<button type="button" id="eaStartTaskBtn" class="ea-composer-send" ' + (m.launching ? 'disabled' : '') + '>'
            + (m.launching ? ICONS.loader : ICONS.arrowUp)
            + '<span>' + (m.launching ? '启动中…' : '执行') + '</span></button>'
            + '</div></div>'
            + '</div>'
          ))
          : (
            // Running / Done Focus-Switched Compact Prompt Summary
            '<div class="ea-prompt-summary" title="' + esc(m.prompt) + '">'
            + '<span class="ea-meta-cmd ea-mono" style="flex-shrink:0">' + esc(meta.cmd) + '</span>'
            + '<span class="ea-prompt-summary-txt">' + esc(m.prompt || m.heading) + '</span>'
            + '<span class="ea-tag ok" style="flex-shrink:0">' + esc(modeLabel) + '</span>'
            + '</div>'
          ))

        + (m.error ? '<div class="ea-box err" style="font-size:13px">' + esc(m.error) + '</div>' : '')

        + (isDispatched
          ? '<div class="ea-exec-card">'
            + '<div class="ea-exec-head">'
            + '<div style="display:flex;align-items:center;gap:8px;min-width:0">'
            + '<span style="font-size:13px;font-weight:600;color:' + (task.status === 'done' ? '#047857' : task.status === 'waiting_auth' || task.status === 'needs_fallback' ? '#b45309' : task.status === 'failed' ? '#be123c' : '#3730a3') + '">' + statusText + '</span>'
            + '<span class="ea-mono" style="font-size:11px;color:#a1a1aa">' + esc(task.taskId) + '</span>'
            + '</div>'
            + '<div style="display:flex;align-items:center;gap:8px">'
            + (logs.length > 0
              ? '<button type="button" id="eaToggleTaskLogs" class="ea-meta-link">' + (logsExpanded ? '收起日志' : ('查看日志 (' + logs.length + ')')) + '</button>'
              : '')
            + (task.status === 'failed'
              ? '<button type="button" id="eaStartTaskBtn" class="ea-btn primary xs">重试</button>'
              : '')
            + (dshBridge && dshBridge.canRunAgent() && task.status !== 'done'
              ? '<button type="button" id="eaManualEscalateBtn" class="ea-btn xs">转Agent</button>'
              : '')
            + '</div></div>'
            + '<div class="ea-steps">'
            + meta.steps.map(function (st, idx) {
              var done = task.status === 'done' || idx < activeStep;
              var active = (task.status === 'pending' || task.status === 'running' || task.status === 'waiting_auth') && idx === activeStep;
              return '<div class="ea-step ' + (done ? 'done' : active ? 'active' : '') + '">'
                + '<span class="ea-step-num">' + (done ? '✓' : (idx + 1)) + '</span>'
                + '<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(st) + '</span>'
                + '</div>';
            }).join('')
            + '</div>'
            + (latestLog && !logsExpanded && task.status !== 'done'
              ? '<div class="ea-exec-live">'
                + '<span class="ea-exec-live-msg" title="' + esc(latestLog.msg) + '">' + esc(latestLog.msg) + '</span>'
                + '<span class="ea-mono" style="font-size:11px;color:#a1a1aa;flex-shrink:0">' + esc(fmtLocalTime(latestLog.ts, true)) + '</span>'
                + '</div>'
              : '')
            + (logs.length > 0 && logsExpanded
              ? '<div id="eaTaskLogBox" class="ea-log-box ea-mono">'
                + logs.map(function (lg) {
                  var timePart = fmtLocalTime(lg.ts, true);
                  return '<div class="ea-log-line"><span class="ea-log-ts">' + esc(timePart) + '</span><span>' + esc(lg.msg) + '</span></div>';
                }).join('')
                + '</div>'
              : '')
            + '</div>'
          : '')

        + (task && task.status === 'needs_fallback'
          ? '<div class="ea-box warn" style="display:flex;align-items:center;justify-content:space-between;gap:12px;font-size:13px">'
            + '<span>' + esc(task.error || '固定脚本未定位到页面元素，需要转交 Agent 自愈并更新选择器') + '</span>'
            + (dshBridge && dshBridge.canRunAgent()
              ? '<button type="button" id="eaManualEscalateBtn" class="ea-btn primary xs">自愈</button>'
              : '')
            + '</div>'
          : '')

        + (task && task.status === 'waiting_auth'
          ? (function () {
            var ap = task.authPrompt || {};
            var authImg = ap.authImage ? mediaUrl(ap.authImage) : '';
            var authUrl = ap.authUrl || '';
            return '<div class="ea-auth-card">'
              + '<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">'
              + '<span style="font-weight:600;color:#92400e">' + esc(ap.reason || task.error || '当前站点需要登录，请扫码或点击下方链接完成登录') + '</span>'
              + '<div style="display:flex;align-items:center;gap:6px;flex-shrink:0">'
              + '<button type="button" id="eaRefreshQrBtn" class="ea-btn xs">刷新码</button>'
              + '<button type="button" id="eaResumeTaskBtn" class="ea-btn primary xs">已登录</button>'
              + '</div></div>'
              + '<div class="ea-auth-grid">'
              + (authImg
                ? '<img src="' + esc(authImg) + '" class="ea-auth-qr" style="cursor:zoom-in" data-preview-img="' + esc(ap.authImage) + '" data-preview-label="登录二维码截图" title="点击查看大图" alt="登录二维码截图" />'
                : '')
              + '<div style="flex:1;min-width:200px;display:flex;flex-direction:column;gap:8px">'
              + '<div style="font-size:12px;color:#92400e;line-height:1.6">'
              + (ap.qrDetected
                ? '1. 用对应 App 直接扫描左侧二维码（可点击截图放大）；<br/>2. 手机确认登录后，点击右上角「我已登录，继续执行」。'
                : '当前页面暂未识别到二维码或不支持扫码登录，请点击下方登录链接在浏览器完成登录，再点击「我已登录，继续执行」。')
              + '</div>'
              + (authUrl
                ? '<div style="display:flex;flex-direction:column;gap:4px">'
                  + '<span style="font-size:11px;color:#78350f;font-weight:500">登录页面链接：</span>'
                  + '<a class="ea-auth-link ea-mono" href="' + esc(authUrl) + '" target="_blank" rel="noopener noreferrer">' + esc(authUrl) + ' ↗</a>'
                  + '</div>'
                : '')
              + '</div></div></div>';
          })()
          : '')

        + (task && (task.resultLines || []).length > 0
          ? '<div class="ea-box" style="display:flex;flex-direction:column;gap:10px;border-radius:12px;padding:16px 18px">'
            + '<div style="font-weight:600;font-size:13px;padding-bottom:8px;border-bottom:1px solid #f4f4f5">执行结果</div>'
            + task.resultLines.map(function (line) {
              var pUrl = line.proofImage ? mediaUrl(line.proofImage) : '';
              return '<div style="padding:6px 0;border-bottom:1px solid #f4f4f5;display:flex;flex-direction:column;gap:8px">'
                + '<div style="display:flex;align-items:center;justify-content:space-between;gap:12px">'
                + '<span style="font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(line.label) + '</span>'
                + '<div style="display:flex;align-items:center;gap:10px;flex-shrink:0">'
                + '<span style="font-size:12px;font-weight:500;color:' + (line.ok ? '#059669' : '#e11d48') + '">' + esc(line.status) + '</span>'
                + (line.previousCoverImage && line.videoId
                  ? '<button type="button" class="ea-btn xs" data-restore-video-cover-id="' + esc(line.videoId) + '" data-restore-video-cover-img="' + esc(line.previousCoverImage) + '">恢复</button>'
                  : line.previousVideoFile && line.videoId
                    ? '<button type="button" class="ea-btn xs" data-restore-video-id="' + esc(line.videoId) + '" data-restore-video-file="' + esc(line.previousVideoFile) + '">恢复</button>'
                    : line.previousImage && line.noteId
                    ? '<button type="button" class="ea-btn xs" data-restore-note-slot="' + esc(line.noteId) + '" data-restore-slot-idx="' + esc(line.slotIndex) + '" data-restore-slot-img="' + esc(line.previousImage) + '">恢复</button>'
                    : line.previousImage && line.profileId !== undefined
                      ? '<button type="button" class="ea-btn xs" data-restore-slot-profile="' + esc(line.profileId) + '" data-restore-slot-idx="' + esc(line.slotIndex) + '" data-restore-slot-img="' + esc(line.previousImage) + '">恢复</button>'
                      : '')
                + (pUrl ? '<button type="button" style="border:none;background:none;padding:0;font-size:12px;font-weight:500;color:#1d4ed8;text-decoration:underline;cursor:pointer" data-preview-img="' + esc(line.proofImage) + '" data-preview-label="操作结果网页凭证 · ' + esc(line.label || '') + '">查看凭证</button>' : '')
                + (line.videoId
                  ? '<button type="button" style="border:none;background:none;padding:0;font-size:12px;font-weight:500;color:#18181b;text-decoration:underline;cursor:pointer" data-modal-open-video="' + esc(line.videoId) + '">查看详情 →</button>'
                  : line.noteId
                    ? '<button type="button" style="border:none;background:none;padding:0;font-size:12px;font-weight:500;color:#18181b;text-decoration:underline;cursor:pointer" data-modal-open-note="' + esc(line.noteId) + '">查看详情 →</button>'
                    : line.profileId
                      ? '<button type="button" style="border:none;background:none;padding:0;font-size:12px;font-weight:500;color:#18181b;text-decoration:underline;cursor:pointer" data-modal-open-profile="' + esc(line.profileId) + '">查看详情 →</button>'
                      : '')
                + '</div></div>'
                + (line.newVideoFile
                  ? '<div style="display:flex;align-items:center;gap:12px;padding-top:4px">'
                    + '<video src="' + esc(videoUrl(line.newVideoFile)) + '" controls playsinline preload="metadata" style="width:104px;height:180px;object-fit:contain;border-radius:8px;border:1px solid #e4e4e7;background:#09090b"></video>'
                    + '</div>'
                  : '')
                + (line.newImage
                  ? '<div style="display:flex;align-items:center;gap:12px;padding-top:4px">'
                    + '<img src="' + esc(mediaUrl(line.newImage)) + '" style="width:88px;height:88px;object-fit:cover;border-radius:8px;border:1px solid #e4e4e7;cursor:zoom-in" data-preview-img="' + esc(line.newImage) + '" data-preview-label="新生成图 · ' + esc(line.label || '') + '" title="点击查看新图原图" alt="新生成图" />'
                    + ((line.previousImage || line.previousCoverImage) ? '<span style="font-size:12px;color:#a1a1aa">已替换旧图</span><img src="' + esc(mediaUrl(line.previousImage || line.previousCoverImage)) + '" style="width:60px;height:60px;object-fit:cover;border-radius:8px;border:1px solid #e4e4e7;opacity:.72;cursor:zoom-in" data-preview-img="' + esc(line.previousImage || line.previousCoverImage) + '" data-preview-label="替换前原图 · ' + esc(line.label || '') + '" title="点击查看旧图原图" alt="原图" />' : '')
                    + '</div>'
                  : '')
                + (pUrl
                  ? '<div class="ea-proof-wrap">'
                    + '<span style="font-size:11px;color:#71717a">' + (hasPlatform('douyin') ? '抖店后台' : platformLabel('xhs') + '后台') + '网页凭证（点击查看大图）</span>'
                    + '<img src="' + esc(pUrl) + '" class="ea-proof-img" data-preview-img="' + esc(line.proofImage) + '" data-preview-label="' + (hasPlatform('douyin') ? '抖店后台' : platformLabel('xhs') + '后台') + '网页凭证 · ' + esc(line.label || '') + '" title="点击查看凭证原图" alt="操作结果网页凭证截图" />'
                    + '</div>'
                  : '')
                + '</div>';
            }).join('')
            + '</div>'
          : '')

        + (task && task.status === 'done'
          ? (function () {
            var isRegenDone = Boolean(m.contextRefs && m.contextRefs.mode === 'regenerate_slot');
            var isRegenNoteDone = Boolean(m.contextRefs && m.contextRefs.mode === 'regenerate_note_slot');
            var isRegenVideoDone = Boolean(m.contextRefs && m.contextRefs.mode === 'regenerate_video');
            var isRegenVideoCoverDone = Boolean(m.contextRefs && m.contextRefs.mode === 'regenerate_video_cover');
            var isVideoGenDone = Boolean(m.contextRefs && m.contextRefs.contentType === 'video');
            var isNoteGenDone = Boolean(m.contextRefs && m.contextRefs.contentType === 'note');
            var isSyncDone = Boolean(m.contextRefs && m.contextRefs.mode === 'sync_products');
            var doneMsg = isRegenVideoCoverDone
              ? '✓ 已原地替换 9:16 视频封面'
              : isRegenVideoDone
                ? '✓ 已原地替换视频'
                : isRegenNoteDone
                  ? ('✓ 已原地替换第 ' + (Number(m.contextRefs.slotIndex || 0) + 1) + ' 张图文配图')
                  : isRegenDone
                    ? ('✓ 已原地替换第 ' + (Number(m.contextRefs.slotIndex || 0) + 1) + ' 张主图')
                    : m.command === 'generate_image'
                      ? (isVideoGenDone ? '✓ 已生成视频并加入发布台' : (isNoteGenDone ? '✓ 已生成图文并加入发布台' : '✓ 已保存为商品新套图并加入发布台'))
                      : isSyncDone
                        ? '✓ 店铺商品已增量同步至产品库'
                        : '✓ 任务执行完成';
            var gotoTxt = (isRegenVideoDone || isRegenVideoCoverDone)
              ? '返回查看视频 →'
              : isRegenNoteDone
                ? '返回查看图文 →'
                : isRegenDone
                  ? '返回查看主图 →'
                  : m.command === 'generate_image'
                    ? '前往发布台 →'
                    : isSyncDone
                      ? '查看产品库 →'
                      : '查看赛马榜 →';
            return '<div style="display:flex;align-items:center;justify-content:space-between;padding-top:10px;border-top:1px solid #f4f4f5">'
              + '<span style="color:#047857;font-weight:500;font-size:13px">' + doneMsg + '</span>'
              + '<button type="button" id="eaTaskDoneGotoBtn" class="ea-composer-send">' + gotoTxt + '</button>'
              + '</div>';
          })()
          : '')
        + '</div></div></div>';
    }

    function renderQueueModal() {
      if (!ui.queueModalOpen) return '';
      var allTasks = ((ui.data && Array.isArray(ui.data.tasks)) ? ui.data.tasks : []).filter(Boolean);
      var activeTasks = allTasks
        .filter(function (tk) { return tk.status === 'pending' || tk.status === 'running' || tk.status === 'waiting_auth'; })
        .sort(function (a, b) {
          var aWait = (a.checkpoints && a.checkpoints.waitingInLiveQueue) ? 1 : 0;
          var bWait = (b.checkpoints && b.checkpoints.waitingInLiveQueue) ? 1 : 0;
          if (aWait !== bWait) return aWait - bWait;
          return String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
        });
      var recentDone = allTasks
        .filter(function (tk) { return tk.status === 'done' || tk.status === 'failed' || tk.status === 'needs_fallback'; })
        .slice(0, 8);

      function renderTaskRow(tk, idx, isActive) {
        var r = tk.contextRefs || {};
        var ck = tk.checkpoints || {};
        var isAssemble = tk.command === 'generate_image' && r.mode === 'assemble_note';
        var isGen = tk.command === 'generate_image' && !isAssemble;
        var isPub = tk.command === 'publish_product';
        var isSyncProd = tk.command === 'fetch_metrics' && r.mode === 'sync_products';
        var isSyncData = tk.command === 'fetch_metrics' && r.mode !== 'sync_products';
        var isDelist = tk.command === 'delist_product';
        var runningTxt = isAssemble ? '组装中' : (isPub ? '发布中' : (isSyncProd ? '同步商品' : (isSyncData ? '同步数据' : (isDelist ? '清理中' : '生成中'))));
        var hasAgentSess = Boolean(tk.sessionId);
        var isCancelledTask = tk.status === 'failed' && /已取消/.test(String(tk.error || ''));
        var stTag = tk.status === 'done'
          ? { txt: hasAgentSess ? 'Agent完成' : '已完成', cls: 'ok' }
          : (tk.status === 'needs_fallback' && hasAgentSess
            ? { txt: 'Agent自愈', cls: 'warn' }
            : (isCancelledTask
              ? { txt: '已取消', cls: '' }
              : (tk.status === 'failed' || tk.status === 'needs_fallback'
                ? { txt: '失败', cls: 'err' }
                : (tk.status === 'waiting_auth'
                  ? { txt: '待登录', cls: 'warn' }
                  : (ck.waitingInLiveQueue
                    ? { txt: '排队中', cls: '' }
                    : (ck.rateLimitRetry
                      ? { txt: '退避重试', cls: 'warn' }
                      : (ck.pendingLiveVideo && ck.pendingLiveVideo.historyId ? { txt: '即梦渲染', cls: 'ok' } : { txt: hasAgentSess ? 'Agent执行' : runningTxt, cls: 'ok' })))))));
        var titleLbl = '';
        if (isAssemble) {
          var asmStrat = r.assemblyStrategy === 'case_cover_rotation' ? '换封面' : '原序';
          titleLbl = '组装 · 实况图文（' + asmStrat + '）';
        } else if (isGen) {
          var actLbl = r.liveReplicateEditMode === 'bg_only' || r.liveReplicateEditMode === 'swap_background' ? '换背景' : (r.liveReplicateEditMode === 'swap_hand' ? '换手模' : (r.liveReplicateEditMode === 'add_text' ? '加文案' : '换产品'));
          titleLbl = r.mode === 'regenerate_note_slot'
            ? ('生成 · 第 ' + (Number(r.slotIndex || 0) + 1) + ' 张 · ' + actLbl)
            : ('生成 · ' + (r.customTitle || '实况复刻').slice(0, 20) + ' · ' + actLbl);
        } else if (isPub) {
          var pubPlat = taskPlatformLabel(r.publishPlatform || r.platform, false);
          var pubCnt = Array.isArray(r.queueIds) ? r.queueIds.length : 1;
          titleLbl = r.isProductListing
            ? ('上架 · ' + pubPlat + '店铺')
            : ('发布 · ' + pubPlat + '图文（' + pubCnt + '篇）');
        } else if (isSyncProd) {
          var spPlat = taskPlatformLabel(r.syncPlatform || r.platform, true);
          titleLbl = '同步商品 · ' + spPlat;
        } else if (isSyncData) {
          var sdPlat = taskPlatformLabel(r.platform || r.syncPlatform, false);
          titleLbl = '同步数据 · ' + sdPlat;
        } else if (isDelist) {
          titleLbl = '清理 · 零曝光图文';
        } else {
          titleLbl = String(tk.prompt || tk.command || '后台任务').slice(0, 28);
        }
        var lastMsg = (tk.status === 'failed' || tk.status === 'needs_fallback') && tk.error
          ? String(tk.error).slice(0, 56)
          : ((Array.isArray(tk.logs) && tk.logs.length > 0) ? String(tk.logs[tk.logs.length - 1].msg || '').slice(0, 56) : '');
        return '<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 12px;border-radius:10px;background:#fff;border:1px solid #f4f4f5">'
          + '<div style="display:flex;align-items:center;gap:8px;min-width:0;flex:1">'
          + (isActive ? '<span class="ea-mono" style="font-size:11px;color:#a1a1aa">#' + (idx + 1) + '</span>' : '')
          + '<span class="ea-tag ' + stTag.cls + '" style="flex-shrink:0">' + esc(stTag.txt) + '</span>'
          + '<div style="min-width:0;flex:1">'
          + '<div style="font-size:12px;font-weight:600;color:#18181b;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(titleLbl) + '</div>'
          + (lastMsg ? '<div style="font-size:11px;color:#71717a;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(lastMsg) + '</div>' : '')
          + '</div>'
          + '</div>'
          + '<div style="display:flex;align-items:center;gap:6px;flex-shrink:0">'
          + ((tk.status === 'failed' || tk.status === 'needs_fallback') && !/已取消/.test(String(tk.error || ''))
            ? '<button type="button" class="ea-btn xs" data-retry-failed-task="' + esc(tk.taskId) + '" title="从断点重新执行">重试</button>'
            : '')
          + '<button type="button" class="ea-btn xs" data-open-task-session="' + esc(tk.taskId) + '">查看</button>'
          + (isActive ? '<button type="button" class="ea-btn ghost xs" data-cancel-gen-task="' + esc(tk.taskId) + '" title="取消该后台任务">×</button>' : '')
          + '</div>'
          + '</div>';
      }

      return '<div id="eaQueueBackdrop" class="ea-backdrop top">'
        + '<div class="ea-modal" style="max-width:min(680px,94vw)">'
        + '<div class="ea-modal-head">'
        + '<div style="display:flex;align-items:center;gap:8px">'
        + (activeTasks.length > 0 ? ICONS.loader : ICONS.sparkles)
        + '<span class="ea-modal-title">全局任务队列</span>'
        + (activeTasks.length > 0 ? '<span class="ea-tag ok">' + activeTasks.length + ' 进行中</span>' : '')
        + '</div>'
        + '<button type="button" id="eaCloseQueueModalBtn" class="ea-btn ghost xs" title="关闭 (Esc)">' + ICONS.x + '</button>'
        + '</div>'
        + '<div class="ea-modal-body" style="display:flex;flex-direction:column;gap:12px;max-height:70vh;overflow-y:auto">'
        + (activeTasks.length > 0
          ? '<div style="display:flex;flex-direction:column;gap:6px">'
            + '<div style="font-size:11px;font-weight:600;color:#71717a">后台运行中 / 排队中（关闭弹窗不中断）</div>'
            + activeTasks.map(function (tk, i) { return renderTaskRow(tk, i, true); }).join('')
            + '</div>'
          : '<div class="ea-empty" style="padding:18px 0">当前无进行中的后台任务</div>')
        + (recentDone.length > 0
          ? '<div style="display:flex;flex-direction:column;gap:6px">'
            + '<div style="font-size:11px;font-weight:600;color:#71717a">最近记录</div>'
            + recentDone.map(function (tk, i) { return renderTaskRow(tk, i, false); }).join('')
            + '</div>'
          : '')
        + '</div></div></div>';
    }

    function renderInlineConfigSection(d, subKey, subSegHtml) {
      var cfg = ensureCfgDraft();
      var mc = cfg.modelConfig || {};
      var llmList = (ui.llmMeta && Array.isArray(ui.llmMeta.models) && ui.llmMeta.models.length > 0)
        ? ui.llmMeta.models
        : [{ key: '', label: ui.llmMetaLoading ? '加载模型中…' : '跟随 DSH 当前默认模型' }];
      var thinkingOpts = [
        ['auto', '默认思考'],
        ['none', '关闭思考'],
        ['low', '低思考'],
        ['medium', '中思考'],
        ['high', '高思考'],
      ];
      var jmModels = (ui.jimengMeta && Array.isArray(ui.jimengMeta.models) && ui.jimengMeta.models.length > 0)
        ? ui.jimengMeta.models
        : [
          { key: '', name: '自动 · Seedream 5.5' },
          { key: 'high_aes_general_v30l_art_fangzhou:general_v3.0_18b', name: 'Seedream 5.5' },
          { key: 'seedream_4_5', name: 'Seedream 4.5' },
          { key: 'seedream_4_0', name: 'Seedream 4.0' },
        ];
      var vidModels = [
        ['dreamina_seedance_40_vision', 'Seedance 2.0 Fast VIP · 0积分'],
        ['dreamina_seedance_40_pro_vision', 'Seedance 2.0 VIP · 0积分'],
        ['dreamina_seedance_40_mini', 'Seedance 2.0 mini'],
        ['dreamina_seedance_45_flash', 'Seedance 2.5 Flash'],
      ];
      var findLlmLbl = function (k) {
        if (!k) return 'DSH 默认';
        var hit = llmList.find(function (x) { return x && x.key === k; });
        return (hit && (hit.label || hit.model)) || k;
      };
      var findImgLbl = function (k) {
        if (!k) return 'Seedream 5.5';
        var hit = jmModels.find(function (x) { return x && (x.key || x.id) === k; });
        return (hit && (hit.name || hit.key)) || k;
      };
      var findVidLbl = function (k) {
        var hit = vidModels.find(function (x) { return x[0] === k; });
        return hit ? hit[1].split(' · ')[0] : (k || 'Seedance 2.0 Fast VIP');
      };

      var activeModelTab = cfg.modelTab || 'copy';
      var linkedFieldsHtml = '';
      if (activeModelTab === 'copy') {
        linkedFieldsHtml = '<div class="ea-cfg-row">'
          + '<div class="ea-quota-field"><label>文案默认模型（标题 / 正文 / 话题 AI 优化）</label>'
          + '<select id="eaCfgCopyModel" class="ea-select">'
          + '<option value="" ' + (!mc.copyModelKey ? 'selected' : '') + '>跟随 DSH 当前默认模型</option>'
          + llmList.filter(function (lm) { return lm && lm.key; }).map(function (lm) {
            return '<option value="' + esc(lm.key) + '" ' + (mc.copyModelKey === lm.key ? 'selected' : '') + '>' + esc(lm.label || lm.model) + '</option>';
          }).join('')
          + '</select></div>'
          + '<div class="ea-quota-field"><label>思考档位</label>'
          + '<select id="eaCfgCopyThinking" class="ea-select">'
          + thinkingOpts.map(function (to) {
            return '<option value="' + to[0] + '" ' + ((mc.copyThinkingLevel || 'auto') === to[0] ? 'selected' : '') + '>' + to[1] + '</option>';
          }).join('')
          + '</select></div></div>';
      } else if (activeModelTab === 'tag') {
        linkedFieldsHtml = '<div class="ea-cfg-row">'
          + '<div class="ea-quota-field"><label>打标签默认模型（素材视觉识别打标，建议选支持看图模型）</label>'
          + '<select id="eaCfgTagModel" class="ea-select">'
          + '<option value="" ' + (!mc.tagModelKey ? 'selected' : '') + '>跟随 DSH 当前默认模型</option>'
          + llmList.filter(function (lm) { return lm && lm.key; }).map(function (lm) {
            return '<option value="' + esc(lm.key) + '" ' + (mc.tagModelKey === lm.key ? 'selected' : '') + '>' + esc(lm.label || lm.model) + '</option>';
          }).join('')
          + '</select></div>'
          + '<div class="ea-quota-field"><label>思考档位</label>'
          + '<select id="eaCfgTagThinking" class="ea-select">'
          + thinkingOpts.map(function (to) {
            return '<option value="' + to[0] + '" ' + ((mc.tagThinkingLevel || 'auto') === to[0] ? 'selected' : '') + '>' + to[1] + '</option>';
          }).join('')
          + '</select></div></div>';
      } else if (activeModelTab === 'image') {
        linkedFieldsHtml = '<div class="ea-cfg-row three">'
          + '<div class="ea-quota-field"><label>生图默认模型（复刻图片 / 定妆首帧）</label>'
          + '<select id="eaCfgImgModel" class="ea-select">'
          + '<option value="" ' + (!mc.imageModel ? 'selected' : '') + '>自动 · Seedream 5.5</option>'
          + jmModels.filter(function (im) { return im && (im.key || im.id); }).map(function (im) {
            var mk = im.key || im.id;
            return '<option value="' + esc(mk) + '" ' + (mc.imageModel === mk ? 'selected' : '') + '>' + esc(im.name || mk) + '</option>';
          }).join('')
          + '</select></div>'
          + '<div class="ea-quota-field"><label>默认分辨率</label>'
          + '<select id="eaCfgImgRes" class="ea-select">'
          + ['1.5k', '2k', '1k'].map(function (ir) {
            return '<option value="' + ir + '" ' + ((mc.imageResolution || '1.5k') === ir ? 'selected' : '') + '>' + ir.toUpperCase() + '</option>';
          }).join('')
          + '</select></div>'
          + '<div class="ea-quota-field"><label>默认比例</label>'
          + '<select id="eaCfgImgRatio" class="ea-select">'
          + ['3:4', '1:1', '9:16', '4:3'].map(function (ar) {
            return '<option value="' + ar + '" ' + ((mc.imageAspectRatio || '3:4') === ar ? 'selected' : '') + '>' + ar + '</option>';
          }).join('')
          + '</select></div></div>'
          + '<div class="ea-cfg-row" style="margin-top:8px">'
          + '<div class="ea-quota-field"><label>即梦生图计费</label>'
          + '<select id="eaCfgImgUnlimited" class="ea-select">'
          + '<option value="unlimited" ' + (mc.imageUnlimited !== false ? 'selected' : '') + '>0积分畅用（默认 · 扣费自动熔断）</option>'
          + '<option value="paid" ' + (mc.imageUnlimited === false ? 'selected' : '') + '>标准积分（允许消耗即梦积分）</option>'
          + '</select></div></div>'
          + (mc.imageUnlimitedGuard
            ? '<div class="ea-box err" style="margin-top:8px;font-size:12px">⚠ 上次 0积分畅用异常扣除了 ' + Math.abs(Number(mc.imageUnlimitedGuard.delta || 0)) + ' 积分，已自动熔断保护。保存计费设置即可解除熔断。</div>'
            : '');
      } else {
        linkedFieldsHtml = '<div class="ea-cfg-row">'
          + '<div class="ea-quota-field"><label>生视频 / 实况默认模型</label>'
          + '<select id="eaCfgVidModel" class="ea-select">'
          + vidModels.map(function (vm) {
            return '<option value="' + esc(vm[0]) + '" ' + ((mc.videoModel || 'dreamina_seedance_40_vision') === vm[0] ? 'selected' : '') + '>' + esc(vm[1]) + '</option>';
          }).join('')
          + '</select></div>'
          + '<div class="ea-quota-field"><label>默认分辨率</label>'
          + '<select id="eaCfgVidRes" class="ea-select">'
          + ['720p', '480p'].map(function (vr) {
            return '<option value="' + vr + '" ' + ((mc.videoResolution || '720p') === vr ? 'selected' : '') + '>' + vr.toUpperCase() + '</option>';
          }).join('')
          + '</select></div></div>';
      }
      var modelCardHtml = '<div class="ea-card" style="padding:18px;display:flex;flex-direction:column;gap:14px">'
        + '<div class="ea-cfg-sec-hd" style="margin-bottom:0">'
        + '<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">'
        + '<span class="ea-cfg-sec-title">模型</span>'
        + '<div class="ea-seg" style="padding:2px">'
        + '<button type="button" class="ea-seg-btn sm ' + (activeModelTab === 'copy' ? 'active' : '') + '" data-cfg-model-tab="copy">文案</button>'
        + '<button type="button" class="ea-seg-btn sm ' + (activeModelTab === 'tag' ? 'active' : '') + '" data-cfg-model-tab="tag">打标签</button>'
        + '<button type="button" class="ea-seg-btn sm ' + (activeModelTab === 'image' ? 'active' : '') + '" data-cfg-model-tab="image">生图</button>'
        + '<button type="button" class="ea-seg-btn sm ' + (activeModelTab === 'video' ? 'active' : '') + '" data-cfg-model-tab="video">视频</button>'
        + '</div></div>'
        + '<button type="button" id="eaSaveQuotaBtn" class="ea-btn primary sm">保存</button>'
        + '</div>'
        + linkedFieldsHtml
        + '<div class="ea-cfg-summary">'
        + '<span>文案：<strong>' + esc(findLlmLbl(mc.copyModelKey)) + '</strong></span>'
        + '<span>打标签：<strong>' + esc(findLlmLbl(mc.tagModelKey)) + '</strong></span>'
        + '<span>生图：<strong>' + esc(findImgLbl(mc.imageModel)) + ' · ' + esc((mc.imageResolution || '1.5k').toUpperCase()) + '</strong></span>'
        + '<span>视频：<strong>' + esc(findVidLbl(mc.videoModel)) + ' · ' + esc((mc.videoResolution || '720p').toUpperCase()) + '</strong></span>'
        + '</div>'
        + '</div>';

      var pw = (d && d.photosSharedWatch) || { enabled: true, autoAssembleCard: true, autoPublishCard: true, albumName: '产品图', minNewLiveCount: 6, importedIds: [], pendingNewCount: 0, totalLiveCount: 0 };
      var pwImportedCnt = Array.isArray(pw.importedIds) ? pw.importedIds.length : 0;
      var pwStatusText = pw.lastError
        ? ('⚠ ' + pw.lastError)
        : ('已导入 ' + pwImportedCnt + ' 张 · 待达标新增 ' + Number(pw.pendingNewCount || 0) + ' 张' + (pw.lastCheckedAt ? (' · 上次检测 ' + fmtLocalTime(pw.lastCheckedAt, true)) : ''));
      var photosWatchCardHtml = '<div class="ea-card" style="padding:18px;display:flex;flex-direction:column;gap:12px">'
        + '<div class="ea-cfg-sec-hd" style="margin-bottom:0">'
        + '<div style="display:flex;align-items:center;gap:14px;flex-wrap:wrap">'
        + '<span class="ea-cfg-sec-title">相册导入</span>'
        + '<label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;color:#52525b;cursor:pointer">'
        + '<input type="checkbox" id="eaCfgPhotosEnabled" class="ea-chk" ' + (pw.enabled !== false ? 'checked' : '') + ' />'
        + '<span>自动监听</span></label>'
        + '<label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;color:#52525b;cursor:pointer">'
        + '<input type="checkbox" id="eaCfgPhotosAssembleCard" class="ea-chk" ' + (pw.autoAssembleCard !== false ? 'checked' : '') + ' />'
        + '<span>组装商品卡</span></label>'
        + '<label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;color:#52525b;cursor:pointer">'
        + '<input type="checkbox" id="eaCfgPhotosAutoPublish" class="ea-chk" ' + (pw.autoPublishCard !== false ? 'checked' : '') + ' />'
        + '<span>自动上架</span></label>'
        + '</div>'
        + '<div style="display:flex;align-items:center;gap:8px">'
        + '<button type="button" id="eaCheckPhotosWatchBtn" class="ea-btn sm" ' + (ui.photosWatchChecking ? 'disabled' : '') + '>' + (ui.photosWatchChecking ? '检测中' : '检测') + '</button>'
        + '<button type="button" id="eaSavePhotosWatchBtn" class="ea-btn primary sm">保存</button>'
        + '</div>'
        + '</div>'
        + '<div class="ea-cfg-row">'
        + '<div class="ea-quota-field"><label>照片 App 相册名称（支持共享相册与普通相册）</label>'
        + '<input id="eaCfgPhotosAlbum" type="text" class="ea-input" maxlength="40" value="' + esc(pw.albumName || '产品图') + '" placeholder="如：产品图" /></div>'
        + '<div class="ea-quota-field"><label>每轮导入张数（新增 ≥ N 张时每轮导入 N 张）</label>'
        + '<input id="eaCfgPhotosMinCount" type="number" min="1" max="30" class="ea-input ea-mono" value="' + esc(String(pw.minNewLiveCount || 6)) + '" /></div>'
        + '</div>'
        + '<div style="font-size:11.5px;color:' + (pw.lastError ? '#be123c' : '#71717a') + '">' + esc(pwStatusText) + '</div>'
        + '</div>';

      var platRows = Array.isArray(ui.platformRows) ? ui.platformRows : [];
      var platformCardHtml = '<div class="ea-card" style="padding:18px;display:flex;flex-direction:column;gap:10px">'
        + '<div class="ea-cfg-sec-hd" style="margin-bottom:2px">'
        + '<span class="ea-cfg-sec-title">平台</span>'
        + '<span style="font-size:11.5px;color:#a1a1aa">停用即隐藏数据（保留），装回立即恢复</span>'
        + '</div>'
        + '<div style="display:flex;align-items:center;gap:20px;flex-wrap:wrap">'
        + (platRows.length > 0
          ? platRows.map(function (p) {
            return '<label style="display:inline-flex;align-items:center;gap:8px;padding:4px 0;font-size:13px;color:#27272a;cursor:pointer">'
              + '<input type="checkbox" class="ea-chk" data-platform-toggle="' + esc(p.id) + '" ' + (p.enabled ? 'checked' : '') + ' />'
              + '<span>' + esc(p.label || p.id) + '</span>'
              + '</label>';
          }).join('')
          : '<div class="ea-empty" style="padding:12px 0">暂无已安装平台</div>')
        + '</div>'
        + '</div>';

      var promptCatalog = Array.isArray(d && d.copyPromptCatalog) && d.copyPromptCatalog.length > 0
        ? d.copyPromptCatalog
        : [];
      var cpDraft = (cfg && cfg.copyPrompts && typeof cfg.copyPrompts === 'object') ? cfg.copyPrompts : {};
      var activePromptKey = (cfg && cfg.promptTab && promptCatalog.some(function (it) { return it.key === cfg.promptTab; }))
        ? cfg.promptTab
        : (promptCatalog[0] ? promptCatalog[0].key : 'liveNoteCopy');
      var activePromptItem = promptCatalog.find(function (it) { return it.key === activePromptKey; }) || promptCatalog[0] || null;
      var activeCustomText = activePromptItem ? String(cpDraft[activePromptItem.key] || '') : '';
      var activeDefaultText = activePromptItem ? String(activePromptItem.defaultPrompt || '') : '';
      var activePromptValue = activeCustomText || activeDefaultText;
      var activeIsCustom = Boolean(activeCustomText && activeCustomText.trim() && activeCustomText.trim() !== activeDefaultText.trim());
      var copyPromptsCardHtml = promptCatalog.length > 0
        ? '<div class="ea-card" style="padding:18px;display:flex;flex-direction:column;gap:12px">'
          + '<div class="ea-cfg-sec-hd" style="margin-bottom:0">'
          + '<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">'
          + '<span class="ea-cfg-sec-title">文案提示词</span>'
          + '<span style="font-size:11.5px;color:#71717a">' + esc(activeIsCustom ? '当前已自定义' : '当前使用默认') + '</span>'
          + '</div>'
          + '<div style="display:flex;align-items:center;gap:8px">'
          + '<button type="button" id="eaResetCopyPromptBtn" class="ea-btn sm" ' + (activeIsCustom ? '' : 'disabled') + '>恢复</button>'
          + '<button type="button" id="eaSaveCopyPromptsBtn" class="ea-btn primary sm">保存</button>'
          + '</div>'
          + '</div>'
          + '<div style="display:flex;flex-wrap:wrap;gap:6px">'
          + promptCatalog.map(function (it) {
            var isAct = it.key === activePromptKey;
            var hasCus = Boolean(cpDraft[it.key] && String(cpDraft[it.key]).trim() && String(cpDraft[it.key]).trim() !== String(it.defaultPrompt || '').trim());
            return '<button type="button" class="ea-btn sm' + (isAct ? ' primary' : '') + '" data-cfg-prompt-tab="' + esc(it.key) + '" style="height:28px;padding:0 11px;font-size:12px">'
              + esc(it.label)
              + (hasCus ? '<span style="display:inline-block;width:5px;height:5px;border-radius:50%;background:' + (isAct ? '#fde047' : '#2563eb') + ';margin-left:5px;vertical-align:middle"></span>' : '')
              + '</button>';
          }).join('')
          + '</div>'
          + (activePromptItem
            ? '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11.5px;color:#71717a">'
              + '<span>' + esc(activePromptItem.desc || '') + '</span>'
              + '<span id="eaCfgCopyPromptCount" class="ea-mono" style="color:#a1a1aa">' + activePromptValue.length + ' / 2000</span>'
              + '</div>'
              + '<textarea id="eaCfgCopyPromptInput" class="ea-input" rows="7" maxlength="2000" style="width:100%;min-height:142px;padding:10px 12px;font-size:12.5px;line-height:1.6;resize:vertical;font-family:inherit" placeholder="留空将使用内置默认提示词">' + esc(activePromptValue) + '</textarea>'
              + '<div style="font-size:11px;color:#a1a1aa">直接修改即生效（点保存落库）；商品物理事实反杜撰锁与违禁词红线始终自动保护。</div>'
            : '')
          + (function () {
            var copyFactors = (Array.isArray(d && d.promptFactors) ? d.promptFactors : [])
              .filter(function (f) { return f && f.scope === 'copy'; })
              .sort(function (a, b) {
                var aLock = a.locked && a.locked !== 'none' ? 1 : 0;
                var bLock = b.locked && b.locked !== 'none' ? 1 : 0;
                if (bLock !== aLock) return bLock - aLock;
                var aRank = a.status === 'hard' ? 2 : (a.status === 'soft' ? 1 : 0);
                var bRank = b.status === 'hard' ? 2 : (b.status === 'soft' ? 1 : 0);
                if (bRank !== aRank) return bRank - aRank;
                return (Number(b.trials) || 0) - (Number(a.trials) || 0);
              })
              .slice(0, 6);
            if (!copyFactors.length) {
              return '<div style="padding-top:10px;border-top:1px solid #f4f4f5;font-size:11.5px;color:#a1a1aa">自动进化因子：同步笔记数据或发布/重组装后自动沉淀 Top-3 正/负向规律（样本 ≥ 3 自动生效）。</div>';
            }
            return '<div style="padding-top:10px;border-top:1px solid #f4f4f5;display:flex;flex-direction:column;gap:8px">'
              + '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px">'
              + '<span style="font-size:12px;font-weight:600;color:#27272a">自动进化因子（L3 动态注入）</span>'
              + '<span style="font-size:11px;color:#a1a1aa">按 CTR / 评论率 / 出单自动升降权，支持置顶或拉黑</span>'
              + '</div>'
              + '<div style="display:flex;flex-direction:column;gap:6px">'
              + copyFactors.map(function (f) {
                var isNeg = f.locked === 'ban' || f.polarity === 'negative';
                var dotColor = isNeg ? '#e11d48' : '#16a34a';
                var statusTxt = f.locked === 'pin' ? '已置顶' : (f.locked === 'ban' ? '已拉黑' : (f.status === 'hard' ? '生效中' : (f.status === 'soft' ? '软推荐' : '观察中')));
                var metaTxt = Math.round((Number(f.winRate) || 0) * 100) + '% · ' + (Number(f.trials) || 0).toFixed(1) + '次'
                  + (Number(f.avgCtr) > 0 ? (' · CTR ' + Number(f.avgCtr).toFixed(1) + '%') : '')
                  + (Number(f.avgCes) > 0 ? (' · CES ' + Math.round(Number(f.avgCes))) : '');
                return '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 10px;border-radius:8px;background:#fafafa;border:1px solid #f4f4f5">'
                  + '<div style="display:flex;align-items:center;gap:8px;min-width:0;flex:1">'
                  + '<span style="width:7px;height:7px;border-radius:50%;background:' + dotColor + ';flex-shrink:0"></span>'
                  + '<span style="font-size:12px;color:#18181b;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(f.label) + '</span>'
                  + '<span style="font-size:11px;color:#71717a;flex-shrink:0">' + esc(statusTxt + ' · ' + metaTxt) + '</span>'
                  + '</div>'
                  + '<div style="display:flex;align-items:center;gap:4px;flex-shrink:0">'
                  + '<button type="button" class="ea-btn xs' + (f.locked === 'pin' ? ' primary' : '') + '" data-lock-factor="' + esc(f.id) + '" data-lock-mode="' + (f.locked === 'pin' ? 'none' : 'pin') + '">置顶</button>'
                  + '<button type="button" class="ea-btn xs' + (f.locked === 'ban' ? ' danger' : '') + '" data-lock-factor="' + esc(f.id) + '" data-lock-mode="' + (f.locked === 'ban' ? 'none' : 'ban') + '">拉黑</button>'
                  + '</div>'
                  + '</div>';
              }).join('')
              + '</div>'
              + '</div>';
          })()
          + '</div>'
        : '';

      var bodyHtml = modelCardHtml + copyPromptsCardHtml + photosWatchCardHtml + platformCardHtml;
      return '<section class="ea-panel" style="display:flex;flex-direction:column;gap:14px">'
        + '<div class="ea-head-row" style="align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px">'
        + subSegHtml
        + '</div>'
        + bodyHtml
        + '</section>';
    }

    function renderQuotaModal() {
      return '';
    }

    function autoResizeComposer(el) {
      if (!el) return;
      el.style.height = 'auto';
      el.style.height = Math.max(68, Math.min(220, el.scrollHeight || 68)) + 'px';
    }

    function openImgPreview(items, startIdx) {
      var list = (Array.isArray(items) ? items : [items])
        .map(function (it) {
          if (typeof it === 'string') return { src: it, label: '' };
          return it && it.src ? Object.assign({}, it, { src: String(it.src), label: String(it.label || '') }) : null;
        })
        .filter(Boolean);
      if (!list.length) return;
      var idx = Math.max(0, Math.min(Number(startIdx || 0), list.length - 1));
      ui.imgPreview = { items: list, index: idx };
      render();
    }

    function openImgPreviewGroup(group, startIdx) {
      var idx = Math.max(0, Number(startIdx || 0));
      if (group === 'launch_queue' && ui.data && Array.isArray(ui.data.queue)) {
        var pendingAll = ui.data.queue.filter(function (q) { return q.publishStatus !== 'published' && q.publishStatus !== 'pending_claim'; });
        var visibleQueue = pendingAll.filter(function (q) {
          if (ui.launchType === 'all') return true;
          var ct = (q.contentType === 'video' || q.videoId) ? 'video' : ((q.contentType === 'note' || q.noteId) ? 'note' : 'card');
          return ct === ui.launchType;
        });
        var qItems = visibleQueue.map(function (q) {
          var isVid = q.contentType === 'video' || Boolean(q.videoId);
          var isNote = !isVid && (q.contentType === 'note' || Boolean(q.noteId));
          var typeTag = isVid ? '视频' : (isNote ? (q.noteType === 'organic' ? '非挂车图文' : '挂车图文') : '商品卡');
          return {
            src: q.image || '001.jpg',
            label: '[' + typeTag + '] ' + (q.title || ''),
            queueId: q.id,
          };
        });
        openImgPreview(qItems, idx);
        return;
      }
      if (group === 'main' && ui.peDraft) {
        var rMain = resolveDraftSetMedia(ui.peDraft);
        var mList = (rMain.mainImages || []).map(function (img, i) {
          return { src: img, label: '主图 ' + (i + 1) + ' / ' + rMain.mainImages.length };
        });
        openImgPreview(mList, idx);
        return;
      }
      if (group === 'detail' && ui.peDraft) {
        var rDet = resolveDraftSetMedia(ui.peDraft);
        var dList = (rDet.detailImages || []).map(function (img, i) {
          return { src: img, label: '详情图 ' + (i + 1) + ' / ' + rDet.detailImages.length };
        });
        openImgPreview(dList, idx);
        return;
      }
      if (group === 'scenes' && ui.peDraft) {
        var scAll = Array.isArray(ui.peDraft.sceneImages) ? ui.peDraft.sceneImages : [];
        var items = [];
        var mappedIdx = 0;
        scAll.forEach(function (sc, i) {
          var srcImg = (sc && sc.image)
            || (sc && sc.bgSceneRefId ? ((scAll.find(function (o) { return o && o.id === sc.bgSceneRefId; }) || {}).image || '') : '');
          if (srcImg) {
            if (i === idx) mappedIdx = items.length;
            items.push({ src: srcImg, label: '场景图 · ' + (sc.scene || ('场景 ' + (i + 1))) });
          }
        });
        openImgPreview(items, mappedIdx);
        return;
      }
      if (group === 'note' && ui.neDraft) {
        var nImgs = Array.isArray(ui.neDraft.images) ? ui.neDraft.images : [];
        var nList = nImgs.map(function (img, i) {
          return { src: img, label: '图文配图 ' + (i + 1) + ' / ' + nImgs.length };
        });
        openImgPreview(nList, idx);
      }
    }

    function renderImgPreviewModal() {
      var pv = ui.imgPreview;
      if (!pv || !Array.isArray(pv.items) || !pv.items.length) return '';
      var idx = Math.max(0, Math.min(pv.index || 0, pv.items.length - 1));
      var cur = pv.items[idx];
      var fullUrl = mediaUrl(cur.src);
      var liveQueueItem = (cur.queueId && ui.data && Array.isArray(ui.data.queue))
        ? ui.data.queue.find(function (q) { return q.id === cur.queueId; })
        : null;
      return '<div id="eaImgPreviewBackdrop" class="ea-lightbox">'
        + '<button type="button" id="eaCloseImgPreview" class="ea-lightbox-close" title="关闭 (Esc)">×</button>'
        + (pv.items.length > 1
          ? '<button type="button" id="eaImgPreviewPrev" class="ea-lightbox-nav prev" title="上一张 (←)">' + ICONS.chevronLeft + '</button>'
            + '<button type="button" id="eaImgPreviewNext" class="ea-lightbox-nav next" title="下一张 (→)">' + ICONS.chevronRight + '</button>'
          : '')
        + '<img src="' + esc(fullUrl) + '" alt="" class="ea-lightbox-img" />'
        + '<div class="ea-lightbox-bar">'
        + (cur.label ? '<span>' + esc(cur.label) + '</span>' : '')
        + (pv.items.length > 1 ? '<span class="ea-mono" style="color:#a1a1aa">' + (idx + 1) + ' / ' + pv.items.length + '</span>' : '')
        + (liveQueueItem
          ? (liveQueueItem.qcPassed
            ? '<span class="ea-tag ok">✓ 质检通过</span>'
            : '<span class="ea-tag err">⚠ ' + esc(liveQueueItem.qcError || '校验未通过') + '</span>')
            + '<button type="button" class="ea-btn xs ' + (liveQueueItem.checked ? 'primary' : '') + '" data-lightbox-toggle-queue="' + esc(liveQueueItem.id) + '">'
            + (liveQueueItem.checked ? '✓ 已勾选' : '勾选发布')
            + '</button>'
            + '<button type="button" class="ea-btn xs" data-lightbox-open-queue="' + esc(liveQueueItem.id) + '">详情</button>'
          : '')
        + '<a href="' + esc(fullUrl) + '" target="_blank" rel="noopener noreferrer" class="ea-lightbox-link">' + (liveQueueItem ? '原图 ↗' : '新窗口打开原图 ↗') + '</a>'
        + '</div>'
        + '</div>';
    }

    var _lastRenderViewKey = '';

    function openApConfirmModal(mode) {
      var curAp = (ui.data && ui.data.autopilot) || {};
      ui.apConfirmModal = {
        mode: mode === 'tick' ? 'tick' : (mode === 'manage' ? 'manage' : 'enable'),
        loading: true,
        submitting: false,
        actions: [],
        rules: [],
        intervalMin: Number(curAp.intervalMin || 30),
        dailyLiveTarget: Number(curAp.dailyLiveTarget || 3),
        dailyNoteTarget: Number(curAp.dailyNoteTarget || 2),
        error: '',
      };
      render();
      api('/autopilot/preview').then(function (data) {
        if (!ui.apConfirmModal) return;
        var apObj = (data && data.autopilot) || {};
        ui.apConfirmModal.loading = false;
        ui.apConfirmModal.actions = Array.isArray(data && data.actions) ? data.actions : [];
        ui.apConfirmModal.rules = Array.isArray(data && data.rules) ? data.rules : [];
        if (apObj.intervalMin) ui.apConfirmModal.intervalMin = Number(apObj.intervalMin);
        if (apObj.dailyLiveTarget) ui.apConfirmModal.dailyLiveTarget = Number(apObj.dailyLiveTarget);
        if (apObj.dailyNoteTarget) ui.apConfirmModal.dailyNoteTarget = Number(apObj.dailyNoteTarget);
        render();
      }).catch(function (err) {
        if (!ui.apConfirmModal) return;
        ui.apConfirmModal.loading = false;
        ui.apConfirmModal.error = (err && err.message) ? err.message : String(err);
        render();
      });
    }

    function renderApConfirmModal() {
      var cm = ui.apConfirmModal;
      if (!cm) return '';
      var isEnable = cm.mode === 'enable';
      var isManage = cm.mode === 'manage';
      var selectableActs = (cm.actions || []).filter(function (a) { return a && !a.readonly; });
      var checkedCnt = selectableActs.filter(function (a) { return a.checked !== false; }).length;
      return '<div id="eaApConfirmBackdrop" class="ea-backdrop">'
        + '<div class="ea-modal" style="max-width:min(520px,92vw)">'
        + '<div class="ea-modal-head">'
        + '<span class="ea-modal-title">' + (isManage ? '管理自动驾驶' : (isEnable ? '确认开启自动驾驶' : '确认本次巡航操作')) + '</span>'
        + '<button type="button" id="eaCloseApConfirmBtn" class="ea-btn ghost xs">×</button>'
        + '</div>'
        + '<div class="ea-modal-body" style="padding:16px 20px;display:flex;flex-direction:column;gap:14px">'
        + (cm.loading
          ? '<div class="ea-empty" style="padding:24px 0">正在推演将执行的操作…</div>'
          : (cm.error
            ? '<div class="ea-box err">' + esc(cm.error) + '</div>'
            : '<div style="font-size:12px;color:#71717a">' + (isManage
                ? '自动驾驶运行中，可修改巡航规则与日目标后点「保存」，或点左下角「暂停」（自动驾驶<strong>永不自动发布</strong>）：'
                : '请勾选本次允许执行的操作（可取消不需要的项；自动驾驶<strong>永不自动发布</strong>，发布仍由你手动确认）：') + '</div>'
              + (cm.actions.length > 0
                ? '<div style="display:flex;flex-direction:column;gap:8px">'
                  + '<div style="font-size:12px;font-weight:600;color:#18181b">本轮即将执行</div>'
                  + cm.actions.map(function (act, idx) {
                    if (act.readonly) {
                      if (act.type === 'wait_auth') {
                        var au = act.auth || {};
                        var auImg = au.authImage ? mediaUrl(au.authImage) : '';
                        var auUrl = String(au.authUrl || '').trim();
                        var auPages = Array.isArray(au.loginPages) ? au.loginPages : [];
                        return '<div class="ea-auth-card" style="display:flex;flex-direction:column;gap:10px">'
                          + '<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">'
                          + '<span style="font-size:12.5px;font-weight:600;color:#92400e">' + esc(act.title) + (act.detail ? ' · ' + esc(act.detail) : '') + '</span>'
                          + '<div style="display:flex;align-items:center;gap:6px;flex-shrink:0">'
                          + (auUrl ? '<a class="ea-btn xs" href="' + esc(auUrl) + '" target="_blank" rel="noopener noreferrer">去登录 ↗</a>' : '')
                          + '<button type="button" id="eaApAuthResolvedBtn" class="ea-btn primary xs" ' + (cm.authClearing ? 'disabled' : '') + '>' + (cm.authClearing ? '刷新中' : '已登录') + '</button>'
                          + '</div></div>'
                          + '<div class="ea-auth-grid">'
                          + (auImg
                            ? '<img src="' + esc(auImg) + '" class="ea-auth-qr" style="cursor:zoom-in" data-preview-img="' + esc(au.authImage) + '" data-preview-label="登录二维码截图" title="点击查看大图" alt="登录二维码截图" />'
                            : '')
                          + '<div style="flex:1;min-width:190px;display:flex;flex-direction:column;gap:6px;font-size:12px;color:#92400e">'
                          + '<div>' + (au.qrDetected
                            ? '用对应 App 扫描左侧二维码完成 Ego Lite 浏览器登录，完成后点击「已登录」刷新巡航列表。'
                            : '请点击上方登录页完成扫码登录，完成后点击「已登录」刷新巡航列表。') + '</div>'
                          + (auPages.length > 1
                            ? '<div style="display:flex;gap:6px;flex-wrap:wrap">'
                              + auPages.map(function (pg) {
                                return '<a class="ea-auth-link" href="' + esc(pg.loginUrl) + '" target="_blank" rel="noopener noreferrer" title="打开' + esc(pg.label || pg.id) + '登录页">' + esc(pg.label || pg.id) + '登录 ↗</a>';
                              }).join('')
                              + '</div>'
                            : '')
                          + '</div></div></div>';
                      }
                      return '<div style="padding:10px 12px;border-radius:10px;background:#fef3c7;color:#92400e;font-size:12px">'
                        + '<div style="font-weight:600">' + esc(act.title) + '</div>'
                        + (act.detail ? '<div style="margin-top:2px;opacity:.9">' + esc(act.detail) + '</div>' : '')
                        + '</div>';
                    }
                    return '<label style="display:flex;align-items:flex-start;gap:10px;padding:10px 12px;border:1px solid #e4e4e7;border-radius:10px;cursor:pointer;background:' + (act.checked !== false ? '#fafafa' : '#fff') + '">'
                      + '<input type="checkbox" data-ap-act-idx="' + idx + '" ' + (act.checked !== false ? 'checked' : '') + ' style="margin-top:3px" />'
                      + '<div style="min-width:0;flex:1">'
                      + '<div style="font-size:13px;font-weight:600;color:#18181b">' + esc(act.title) + '</div>'
                      + (act.detail ? '<div style="font-size:12px;color:#71717a;margin-top:2px">' + esc(act.detail) + '</div>' : '')
                      + '</div></label>';
                  }).join('')
                  + '</div>'
                : '<div style="padding:12px;border-radius:10px;background:#f4f4f5;font-size:12px;color:#52525b">当前暂无待派发动作，开启后将按设定间隔持续巡航监控。</div>')
              + ((isEnable || isManage) && cm.rules.length > 0
                ? '<div style="display:flex;flex-direction:column;gap:8px;padding-top:6px;border-top:1px solid #f4f4f5">'
                  + '<div style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px">'
                  + '<label style="display:flex;flex-direction:column;gap:4px;font-size:11.5px;color:#52525b"><span>巡航间隔(分)</span><input type="number" id="eaApModalInterval" min="5" max="240" value="' + esc(String(cm.intervalMin || 30)) + '" class="ea-input" style="height:30px;padding:0 8px;font-size:12.5px" /></label>'
                  + '<label style="display:flex;flex-direction:column;gap:4px;font-size:11.5px;color:#52525b"><span>日造 Live</span><input type="number" id="eaApModalLiveTarget" min="1" max="30" value="' + esc(String(cm.dailyLiveTarget || 3)) + '" class="ea-input" style="height:30px;padding:0 8px;font-size:12.5px" /></label>'
                  + '<label style="display:flex;flex-direction:column;gap:4px;font-size:11.5px;color:#52525b"><span>日组图文</span><input type="number" id="eaApModalNoteTarget" min="1" max="20" value="' + esc(String(cm.dailyNoteTarget || 2)) + '" class="ea-input" style="height:30px;padding:0 8px;font-size:12.5px" /></label>'
                  + '</div>'
                  + '<div style="font-size:12px;font-weight:600;color:#18181b">定时巡航允许项</div>'
                  + cm.rules.map(function (rl, rIdx) {
                    return '<label style="display:flex;align-items:center;gap:8px;font-size:12.5px;color:#3f3f46;cursor:pointer;padding:2px 0">'
                      + '<input type="checkbox" data-ap-rule-idx="' + rIdx + '" ' + (rl.enabled ? 'checked' : '') + ' />'
                      + '<span>' + esc(rl.label) + '</span>'
                      + '</label>';
                  }).join('')
                  + '</div>'
                : '')))
        + '</div>'
        + '<div class="ea-modal-foot" style="display:flex;justify-content:flex-end;align-items:center;gap:8px;padding:12px 20px;border-top:1px solid #f4f4f5">'
        + (isManage
          ? '<button type="button" id="eaApPauseBtn" class="ea-btn" style="margin-right:auto;color:#dc2626;border-color:#fecaca" ' + (cm.loading || cm.submitting ? 'disabled' : '') + '>暂停</button>'
          : '')
        + '<button type="button" id="eaCancelApConfirmBtn" class="ea-btn">取消</button>'
        + '<button type="button" id="eaApConfirmSubmitBtn" class="ea-btn primary" ' + (cm.loading || cm.submitting || (!isEnable && !isManage && checkedCnt === 0) ? 'disabled' : '') + '>'
        + (cm.submitting ? '处理中…' : (isManage ? '保存' : (isEnable ? '确认开启' : ('确认执行 (' + checkedCnt + ')'))))
        + '</button>'
        + '</div></div></div>';
    }

    function renderDailyPackQrModal() {
      var m = ui.dailyPackQrModal;
      if (!m) return '';
      var data = m.data || null;
      return '<div id="eaDailyPackQrBackdrop" class="ea-backdrop" style="z-index:65">'
        + '<div class="ea-modal" style="max-width:400px">'
        + '<div class="ea-modal-head">'
        + '<span class="ea-modal-title">1 码连发' + (data ? (' · ' + Number(data.count || 0) + ' 篇') : '') + '</span>'
        + '<button type="button" id="eaCloseDailyPackQrBtn" class="ea-btn ghost xs" title="关闭 (Esc)">' + ICONS.x + '</button>'
        + '</div>'
        + '<div class="ea-modal-body" style="align-items:center;text-align:center;gap:14px">'
        + (m.loading
          ? '<div class="ea-empty">正在生成聚合码…</div>'
          : (m.error
            ? '<div class="ea-box err" style="width:100%">' + esc(m.error) + '</div>'
            : (data
              ? '<div style="padding:12px;border-radius:14px;border:1px solid #e4e4e7;background:#fff;display:inline-flex" title="iPhone 相机扫码打开今日待发清单，扫码后按落地页指引连续发布">' + (data.qrSvg || '') + '</div>'
                + '<div style="font-size:12.5px;color:#71717a">iPhone 相机扫码 · 同 Wi-Fi 直连</div>'
                + (Array.isArray(data.items) && data.items.length > 0
                  ? '<div style="width:100%;max-height:170px;overflow-y:auto;text-align:left;border:1px solid #f0f0f3;border-radius:10px;padding:8px 10px;display:flex;flex-direction:column;gap:6px;background:#fafafa">'
                    + data.items.map(function (it, idx) {
                      return '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px">'
                        + '<span style="color:#18181b;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">#' + (idx + 1) + ' ' + esc(it.title || '未命名图文') + '</span>'
                        + (it.photosAlbumName ? '<span class="ea-tag ok" style="font-size:10px;flex-shrink:0" title="已同步至独立相簿，iPhone 选图直接进此相簿">' + esc(it.photosAlbumName) + '</span>' : '')
                        + '</div>';
                    }).join('')
                    + '</div>'
                  : '')
              : '')))
        + '</div></div></div>';
    }

    function renderMediaImportModal() {
      var mim = ui.mediaImportModal;
      if (!mim) return '';
      var profs = (ui.data && Array.isArray(ui.data.baseProfiles)) ? ui.data.baseProfiles : [];
      var filesArr = Array.isArray(mim.files) ? mim.files : [];
      var fileCount = filesArr.length;
      // 预览统计可自动合并为 Live 实况的同名「图片 + 视频」组数
      var pairPreview = (function () {
        var map = {};
        filesArr.forEach(function (f) {
          var low = String(f && f.name || '').normalize('NFC').trim().toLowerCase();
          if (low.endsWith('.pvt.zip') || low.endsWith('.zip')) return;
          var isVid = /\.(mp4|mov|m4v|webm)$/i.test(low);
          var isImg = /\.(jpg|jpeg|png|webp|gif|heic|heif)$/i.test(low);
          if (!isVid && !isImg) return;
          var stem = normalizeMediaStem(low);
          map[stem] = map[stem] || { img: false, vid: false };
          if (isImg) map[stem].img = true;
          if (isVid) map[stem].vid = true;
        });
        return Object.keys(map).filter(function (k) { return map[k].img && map[k].vid; }).length;
      }());
      var scenePresets = ['窗边光', '桌面', '对镜', '车内', '户外', '棚拍'];
      return '<div id="eaMediaImportBackdrop" class="ea-backdrop">'
        + '<div class="ea-modal" style="max-width:min(440px,92vw);border-radius:16px">'
        + '<div class="ea-modal-head" style="padding:18px 24px">'
        + '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">'
        + '<span class="ea-modal-title" style="font-size:15px">导入素材</span>'
        + '<span class="ea-tag sub">' + fileCount + ' 个文件</span>'
        + (pairPreview > 0 ? '<span class="ea-tag ok">自动合并 ' + pairPreview + ' 组 Live</span>' : '')
        + '</div>'
        + '<button type="button" id="eaCloseMediaImportModal" class="ea-btn ghost xs" ' + (mim.importing ? 'disabled' : '') + '>' + ICONS.x + '</button>'
        + '</div>'
        + '<div class="ea-modal-body" style="padding:22px 24px;gap:20px">'
        + '<div style="display:flex;flex-direction:column;gap:8px">'
        + '<label style="font-size:12px;font-weight:600;color:#3f3f46">' + (mim.assembleCard ? '克隆商品' : '关联商品') + '</label>'
        + '<select id="eaImportMediaProfile" class="ea-select" style="width:100%;height:38px;border-radius:10px;padding:0 12px;font-size:13px">'
        + '<option value="">' + (mim.assembleCard ? '使用默认模版' : '不关联') + '</option>'
        + profs.map(function (p) {
          var sel = mim.profileId === p.id ? ' selected' : '';
          return '<option value="' + esc(p.id) + '"' + sel + '>' + esc(p.shortTitle || p.title || p.code) + '</option>';
        }).join('')
        + '</select>'
        + '</div>'
        + '<div style="display:flex;flex-direction:column;gap:10px">'
        + '<label style="font-size:12px;font-weight:600;color:#3f3f46">拍摄场景</label>'
        + '<div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px">'
        + scenePresets.map(function (sc) {
          var on = mim.scene === sc;
          return '<button type="button" data-pick-import-scene="' + esc(sc) + '" style="height:34px;border-radius:10px;border:1px solid ' + (on ? '#18181b' : '#e4e4e7') + ';background:' + (on ? '#18181b' : '#fff') + ';color:' + (on ? '#fff' : '#3f3f46') + ';font-size:12.5px;font-weight:' + (on ? '600' : '500') + ';cursor:pointer;font-family:inherit;transition:all .12s">' + esc(sc) + '</button>';
        }).join('')
        + '</div>'
        + '<input id="eaImportMediaSceneInput" type="text" class="ea-input" style="width:100%;height:38px;border-radius:10px;padding:0 12px;font-size:13px" maxlength="24" placeholder="其他场景（可选）" value="' + esc(mim.customScene || '') + '" />'
        + '</div>'
        + '<div style="display:flex;flex-direction:column;gap:8px">'
        + '<label style="font-size:12px;font-weight:600;color:#3f3f46">导入后动作</label>'
        + '<button type="button" data-toggle-import-opt="assembleCard" style="height:38px;border-radius:10px;border:1px solid ' + (mim.assembleCard ? '#18181b' : '#e4e4e7') + ';background:' + (mim.assembleCard ? '#fafafa' : '#fff') + ';color:#18181b;font-size:13px;font-weight:' + (mim.assembleCard ? '600' : '500') + ';display:flex;align-items:center;justify-content:center;gap:8px;cursor:pointer;font-family:inherit">'
        + '<span style="width:15px;height:15px;border-radius:4px;border:1.5px solid ' + (mim.assembleCard ? '#18181b' : '#d4d4d8') + ';background:' + (mim.assembleCard ? '#18181b' : '#fff') + ';color:#fff;font-size:11px;display:inline-flex;align-items:center;justify-content:center">' + (mim.assembleCard ? '✓' : '') + '</span>'
        + '<span>组装商品卡</span></button>'
        + '</div>'
        + '</div>'
        + '<div style="display:flex;align-items:center;justify-content:flex-end;gap:10px;padding:16px 24px 20px;border-top:1px solid #f4f4f5">'
        + '<button type="button" id="eaCloseMediaImportModalFoot" class="ea-btn" style="height:36px;padding:0 18px;border-radius:10px" ' + (mim.importing ? 'disabled' : '') + '>取消</button>'
        + '<button type="button" id="eaConfirmMediaImportBtn" class="ea-btn primary" style="height:36px;padding:0 22px;border-radius:10px" ' + (mim.importing ? 'disabled' : '') + '>' + (mim.importing ? (ICONS.loader + '<span>导入中</span>') : '导入') + '</button>'
        + '</div>'
        + '</div></div>';
    }

    function renderNoteQrModal() {
      var qm = ui.noteQrModal;
      if (!qm) return '';
      var data = qm.data || null;
      return '<div id="eaNoteQrBackdrop" class="ea-backdrop">'
        + '<div class="ea-modal" style="max-width:min(520px,94vw)">'
        + '<div class="ea-modal-head">'
        + '<div style="display:flex;align-items:center;gap:8px">'
        + ICONS.sparkles
        + '<span class="ea-modal-title">扫码发布</span>'
        + '</div>'
        + '<button type="button" id="eaCloseNoteQrModal" class="ea-btn ghost xs" title="关闭 (Esc)">' + ICONS.x + '</button>'
        + '</div>'
        + '<div class="ea-modal-body" style="display:flex;flex-direction:column;gap:14px">'
        + (qm.loading
          ? '<div class="ea-empty" style="padding:28px 0">正在生成发布码…</div>'
          : (qm.error
            ? '<div class="ea-empty" style="color:#dc2626;padding:24px 0">' + esc(qm.error) + '</div>'
            : (data
              ? (data.photosAlbumName
                  ? '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 12px;border-radius:10px;border:1px solid #a7f3d0;background:#ecfdf5;font-size:12px;color:#065f46" title="iPhone 选图直接点此相簿全选，不混图">'
                    + '<span>✓ 独立相簿：<strong>' + esc(data.photosAlbumName) + '</strong></span>'
                    + '</div>'
                  : '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 12px;border-radius:10px;border:1px solid #e4e4e7;background:#fafafa;font-size:12px;color:#52525b">'
                    + '<span>未同步相簿</span>'
                    + '<button type="button" class="ea-btn xs" data-qr-import-photos="' + esc(data.noteId) + '" ' + (ui.nePhotosImporting ? 'disabled' : '') + ' title="免解压一键导入 Mac 照片 App 并建立独立相簿，防止 iPhone 选图混图">' + (ui.nePhotosImporting ? '入库中' : '入相册') + '</button>'
                    + '</div>')
                + '<div style="display:grid;grid-template-columns:' + (hasPlatform('xhs') && hasPlatform('douyin') ? '1fr 1fr' : '1fr') + ';gap:14px">'
                + (hasPlatform('xhs')
                  ? '<div style="border:1px solid #fecdd3;background:#fff5f6;border-radius:14px;padding:14px;display:flex;flex-direction:column;align-items:center;gap:10px" title="iPhone 相机扫码自动复制文案并直达小红书发布页">'
                    + '<span style="display:inline-flex;align-items:center;gap:6px;font-size:13px;font-weight:700;color:#ff2442">小红书</span>'
                    + '<div style="background:#fff;padding:8px;border-radius:10px;border:1px solid #ffe4e6;line-height:0">' + data.xhs.qrSvg + '</div>'
                    + '</div>'
                  : '')
                + (hasPlatform('douyin')
                  ? '<div style="border:1px solid #e4e4e7;background:#fafafa;border-radius:14px;padding:14px;display:flex;flex-direction:column;align-items:center;gap:10px" title="iPhone 相机扫码自动复制文案并直达抖音发布页">'
                    + '<span style="display:inline-flex;align-items:center;gap:6px;font-size:13px;font-weight:700;color:#18181b">抖音</span>'
                    + '<div style="background:#fff;padding:8px;border-radius:10px;border:1px solid #e4e4e7;line-height:0">' + data.douyin.qrSvg + '</div>'
                    + '</div>'
                  : '')
                + '</div>'
              : '')))
        + '</div></div></div>';
    }

    function renderMediaDetailModal() {
      var mm = ui.mediaDetailModal;
      if (!mm || !mm.id) return '';
      var list = (ui.data && Array.isArray(ui.data.mediaAssets)) ? ui.data.mediaAssets : [];
      var item = list.find(function (x) { return x && x.id === mm.id; });
      if (!item) return '';
      var isLive = item.mediaType === 'live';
      var isVid = item.mediaType === 'video';
      var canPlay = Boolean(item.video);
      var curMode = mm.mediaMode === 'image' ? 'image' : 'live';
      var showVid = canPlay && (isVid || curMode === 'live');
      var typeLbl = isLive ? '实况图' : (isVid ? '视频' : '图片');
      var profs = (ui.data && Array.isArray(ui.data.baseProfiles)) ? ui.data.baseProfiles : [];
      var tags = Array.isArray(item.tags) ? item.tags : [];

      return '<div id="eaMediaModalBackdrop" class="ea-backdrop">'
        + '<div class="ea-cd-modal" role="dialog" aria-modal="true">'
        + '<div class="ea-cd-hd">'
        + '<div style="min-width:0;flex:1">'
        + '<div class="ea-cd-hd-title">' + esc(item.title || item.video || item.image) + '</div>'
        + '<div class="ea-cd-hd-sub">' + esc(typeLbl + ' · ' + (item.video || item.image)) + '</div>'
        + '</div>'
        + '<div style="display:flex;align-items:center;gap:10px;flex-shrink:0">'
        + '<button type="button" class="ea-btn" data-photos-single-media="' + esc(item.id) + '" ' + (ui.mediaPhotosImporting ? 'disabled' : '') + ' title="导入照片 App">入相册</button>'
        + '<button type="button" class="ea-btn" data-promote-media-case="' + esc(item.id) + '" title="加入参考案例库">设为案例</button>'
        + '<button type="button" class="ea-btn" data-export-single-media="' + esc(item.id) + '">导出</button>'
        + '<button type="button" class="ea-cd-rep-btn" data-replicate-media="' + esc(item.id) + '">复刻</button>'
        + '<button type="button" id="eaCloseMediaModal" class="ea-btn ghost xs" title="关闭 (Esc)">' + ICONS.x + '</button>'
        + '</div>'
        + '</div>'
        + '<div class="ea-cd-body">'
        + '<div class="ea-cd-left">'
        + '<div class="ea-cd-stage">'
        + (showVid
          ? '<video class="ea-auto-live" src="' + esc(videoUrl(item.video)) + '" ' + (item.image ? ('poster="' + esc(mediaUrl(item.image)) + '"') : '') + ' muted loop playsinline autoplay controls></video>'
          : '<img src="' + esc(mediaUrl(item.image || '001.jpg')) + '" alt="" />')
        + (isLive ? '<span class="ea-case-live-badge">◌ LIVE</span>' : (isVid ? '<span class="ea-case-live-badge">▶ 视频</span>' : ''))
        + (isLive && item.image && item.video
          ? '<div class="ea-cd-mode-seg">'
            + '<button type="button" class="ea-cd-mode-btn ' + (curMode === 'live' ? 'active' : '') + '" data-media-detail-mode="live">实况</button>'
            + '<button type="button" class="ea-cd-mode-btn ' + (curMode === 'image' ? 'active' : '') + '" data-media-detail-mode="image">图片</button>'
            + '</div>'
          : '')
        + '</div>'
        + '</div>'
        + '<div class="ea-cd-right">'
        + '<div>'
        + '<div class="ea-cd-lbl">素材名称</div>'
        + '<input id="eaMediaDetailTitle" type="text" class="ea-input" style="width:100%" value="' + esc(item.title || '') + '" placeholder="输入素材名称…" />'
        + '</div>'
        + '<div>'
        + '<div class="ea-cd-lbl">素材标签</div>'
        + '<div style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:8px">'
        + (tags.length > 0
          ? tags.map(function (tg) {
            return '<span class="ea-mem-pill" style="font-size:11px"><span>#' + esc(tg) + '</span>'
              + '<button type="button" data-media-del-tag="' + esc(tg) + '" title="移除标签">×</button></span>';
          }).join('')
          : '<span style="font-size:11px;color:#a1a1aa">暂无标签</span>')
        + '</div>'
        + '<div style="display:flex;gap:6px;align-items:center">'
        + '<div class="ea-ai-input-wrap" style="flex:1">'
        + '<input id="eaMediaTagInput" type="text" class="ea-input" style="width:100%;padding-right:36px" placeholder="输入标签后回车，或点 AI 自动打标…" value="' + esc(mm.tagInput || '') + '" />'
        + '<span class="ea-ai-input-tools">'
        + '<button type="button" id="eaMediaAiTagBtn" class="ea-ai-orb-btn" data-media-ai-tag="' + esc(item.id) + '" ' + (ui.mediaAiTaggingId ? 'disabled' : '') + ' title="AI 视觉识别打标签（自动识别拍摄角度/场景/主体特征/用途）">' + (ui.mediaAiTaggingId === item.id ? ICONS.loader : 'AI') + '</button>'
        + '</span></div>'
        + '<button type="button" id="eaMediaAddTagBtn" class="ea-btn">添加</button>'
        + '</div>'
        + '</div>'
        + '<div>'
        + '<div class="ea-cd-lbl">关联产品</div>'
        + '<select id="eaMediaProfileSelect" class="ea-select" style="width:100%">'
        + '<option value="">未关联产品</option>'
        + profs.map(function (bp) {
          return '<option value="' + esc(bp.id) + '" ' + (item.baseProfileId === bp.id ? 'selected' : '') + '>' + esc((bp.shortTitle || bp.title || bp.id).slice(0, 36)) + '</option>';
        }).join('')
        + '</select>'
        + '</div>'
        + '<div style="border-top:1px solid #f0f0f3;padding-top:12px;font-size:11px;color:#71717a;display:flex;flex-direction:column;gap:4px">'
        + '<div>类型：' + esc(typeLbl) + '</div>'
        + (item.image ? '<div class="ea-mono">图片：' + esc(item.image) + '</div>' : '')
        + (item.video ? '<div class="ea-mono">视频：' + esc(item.video) + '</div>' : '')
        + (item.pvtZip ? '<div class="ea-mono">实况包：' + esc(item.pvtZip) + '</div>' : '')
        + '</div>'
        + '</div>'
        + '</div>'
        + '</div>'
        + '</div>';
    }

    function openCaseDetailModalById(id) {
      var vr = getViral(id);
      if (!vr) return;
      var rawLive = (Array.isArray(vr.liveMedia) && vr.liveMedia.length > 0)
        ? vr.liveMedia.map(function (m) {
          return {
            image: String(m.image || '').trim(),
            video: String(m.video || '').trim(),
            pvtZip: String(m.pvtZip || '').trim(),
            isLive: Boolean(m.isLive || m.video),
          };
        })
        : (Array.isArray(vr.images) && vr.images.length > 0
          ? vr.images.map(function (img) { return { image: String(img || '').trim(), video: '', pvtZip: '', isLive: false }; })
          : (vr.imageUrl ? [{ image: String(vr.imageUrl).trim(), video: '', pvtZip: '', isLive: false }] : []));
      ui.caseDetailModal = {
        id: vr.id,
        slideIdx: 0,
        showRepInfo: false,
        mediaMode: 'live',
        saving: false,
        dirty: false,
        draft: {
          title: String(vr.title || ''),
          body: String(vr.body || ''),
          hashtagsText: (Array.isArray(vr.hashtags) ? vr.hashtags : []).map(function (h) { return '#' + String(h).replace(/^#/, ''); }).join(' '),
          deconstructedPrompt: String(vr.deconstructedPrompt || vr.sourceText || ''),
          liveMedia: rawLive,
        },
      };
      render();
    }

    function renderCaseDetailModal() {
      var cm = ui.caseDetailModal;
      if (!cm || !cm.id) return '';
      var vr = getViral(cm.id);
      if (!vr) return '';
      var draft = cm.draft || {
        title: String(vr.title || ''),
        body: String(vr.body || ''),
        hashtagsText: (Array.isArray(vr.hashtags) ? vr.hashtags : []).map(function (h) { return '#' + String(h).replace(/^#/, ''); }).join(' '),
        deconstructedPrompt: String(vr.deconstructedPrompt || vr.sourceText || ''),
        liveMedia: Array.isArray(vr.liveMedia) && vr.liveMedia.length > 0
          ? vr.liveMedia.slice()
          : (Array.isArray(vr.images) && vr.images.length > 0
            ? vr.images.map(function (img) { return { image: img, video: '', pvtZip: '', isLive: false }; })
            : (vr.imageUrl ? [{ image: vr.imageUrl, video: '', pvtZip: '', isLive: false }] : [])),
      };
      var liveArr = Array.isArray(draft.liveMedia) && draft.liveMedia.length > 0
        ? draft.liveMedia
        : [{ image: '001.jpg', video: '', pvtZip: '', isLive: false }];
      var safeIdx = Math.min(Math.max(0, Number(cm.slideIdx || 0)), Math.max(0, liveArr.length - 1));
      var curMedia = liveArr[safeIdx] || { image: '001.jpg', video: '', isLive: false };
      var isLiveSlide = Boolean(curMedia.isLive || curMedia.video);
      var canPlayLive = Boolean(curMedia.video);
      var curMediaMode = cm.mediaMode === 'image' ? 'image' : 'live';
      var showLiveVideo = canPlayLive && curMediaMode === 'live';
      var hasLiveAny = liveArr.some(function (m) { return Boolean(m && (m.isLive || m.video)); });
      var subParts = [liveArr.length + ' 张' + (hasLiveAny ? '实况/图片' : '图片')];
      if (vr.refStats) subParts.push(vr.refStats);
      subParts.push('支持删减/替换/导入/拖拽调序');
      var showRep = Boolean(cm.showRepInfo);

      return '<div id="eaCaseModalBackdrop" class="ea-backdrop">'
        + '<div class="ea-cd-modal" role="dialog" aria-modal="true">'
        + '<input id="eaCaseAddSlideInput" type="file" accept="image/*,video/*,.heic,.heif,.zip,.pvt.zip" multiple style="display:none" />'
        + '<input id="eaCaseReplaceSlideInput" type="file" accept="image/*,video/*,.heic,.heif,.zip,.pvt.zip" style="display:none" />'
        + '<div class="ea-cd-hd">'
        + '<div style="min-width:0;flex:1">'
        + '<div class="ea-cd-hd-title">' + esc(draft.title || '未命名案例') + (cm.dirty ? '<span style="margin-left:6px;font-size:11px;font-weight:500;color:#d97706">未保存</span>' : '') + '</div>'
        + '<div class="ea-cd-hd-sub">' + esc(subParts.join(' · ')) + '</div>'
        + '</div>'
        + '<div style="display:flex;align-items:center;gap:8px;flex-shrink:0">'
        + '<button type="button" id="eaSaveCaseBtn" class="ea-btn primary xs" ' + (cm.saving ? 'disabled' : '') + '>' + (cm.saving ? '保存中' : '保存') + '</button>'
        + '<button type="button" class="ea-btn xs" data-replicate-case="' + esc(vr.id) + '">复刻</button>'
        + '<button type="button" id="eaCloseCaseModal" class="ea-btn ghost xs" title="关闭">' + ICONS.x + '</button>'
        + '</div>'
        + '</div>'
        + '<div class="ea-cd-body">'
        + '<div class="ea-cd-left" style="flex-direction:column;gap:10px;padding:16px">'
        + '<div style="position:relative;width:100%;display:flex;align-items:center;justify-content:center;flex:1;min-height:0">'
        + (liveArr.length > 1 ? '<button type="button" id="eaCaseModalPrev" class="ea-cd-arrow prev" title="上一张">‹</button>' : '')
        + '<div class="ea-cd-stage">'
        + (showLiveVideo
          ? '<video class="ea-auto-live" src="' + esc(videoUrl(curMedia.video)) + '" poster="' + esc(mediaUrl(curMedia.image || '001.jpg')) + '" muted loop playsinline autoplay controls></video>'
          : '<img src="' + esc(mediaUrl(curMedia.image || '001.jpg')) + '" alt="" />')
        + (isLiveSlide ? '<span class="ea-case-live-badge">◌ LIVE</span>' : '')
        + (canPlayLive
          ? '<div class="ea-cd-mode-seg">'
            + '<button type="button" class="ea-cd-mode-btn ' + (curMediaMode === 'live' ? 'active' : '') + '" data-case-media-mode="live">实况</button>'
            + '<button type="button" class="ea-cd-mode-btn ' + (curMediaMode === 'image' ? 'active' : '') + '" data-case-media-mode="image">图片</button>'
            + '</div>'
          : '')
        + '<div style="position:absolute;left:10px;bottom:10px;display:flex;align-items:center;gap:6px;z-index:2">'
        + '<button type="button" id="eaCaseReplaceSlideBtn" class="ea-btn xs" style="background:rgba(24,24,27,.72);color:#fff;border-color:rgba(255,255,255,.22)" title="替换当前图片或实况视频">替换</button>'
        + '</div>'
        + '</div>'
        + (liveArr.length > 1 ? '<button type="button" id="eaCaseModalNext" class="ea-cd-arrow next" title="下一张">›</button>' : '')
        + '</div>'
        + '<div class="ea-strip" style="width:100%;justify-content:flex-start">'
        + liveArr.map(function (mItem, ti) {
          var slLive = Boolean(mItem && (mItem.isLive || mItem.video));
          return '<div class="ea-mini ' + (ti === safeIdx ? 'active' : '') + '" draggable="true" data-drag-kind="case" data-drag-idx="' + ti + '" data-case-slide-idx="' + ti + '" style="cursor:pointer" title="点击切换，拖拽可调顺序">'
            + '<img src="' + esc(mediaUrl((mItem && mItem.image) || '001.jpg')) + '" alt="" draggable="false" />'
            + (slLive ? '<span style="position:absolute;left:3px;top:3px;padding:0 4px;border-radius:3px;background:rgba(24,24,27,.68);color:#fff;font-size:8.5px;font-weight:600;pointer-events:none">LIVE</span>' : '')
            + '<button type="button" class="ea-mini-del" data-del-case-slide="' + ti + '" title="删除此张">×</button>'
            + '</div>';
        }).join('')
        + (liveArr.length < 9
          ? '<button type="button" id="eaCaseAddSlideBtn" class="ea-add-slot" title="导入图片或实况视频">' + ICONS.imagePlus + '<span>导入</span></button>'
          : '')
        + '</div>'
        + '</div>'
        + '<div class="ea-cd-right">'
        + '<div>'
        + '<div class="ea-cd-lbl">标题</div>'
        + '<input id="eaCaseEditTitle" type="text" class="ea-input" style="width:100%;font-weight:500" value="' + esc(draft.title || '') + '" placeholder="输入案例标题…" />'
        + '</div>'
        + '<div>'
        + '<div class="ea-cd-lbl">正文</div>'
        + '<textarea id="eaCaseEditBody" rows="5" class="ea-textarea" placeholder="输入或删减案例正文…">' + esc(draft.body || '') + '</textarea>'
        + '</div>'
        + '<div>'
        + '<div class="ea-cd-lbl">话题标签（空格分隔）</div>'
        + '<input id="eaCaseEditHashtags" type="text" class="ea-input" style="width:100%" value="' + esc(draft.hashtagsText || '') + '" placeholder="#标签1 #标签2" />'
        + '</div>'
        + '<div style="border-top:1px solid #f0f0f3;padding-top:14px">'
        + '<button type="button" id="eaToggleCaseRepInfo" class="ea-cd-collapse-btn">'
        + '<span>' + (showRep ? '⌄' : '›') + '</span><span>复刻参考</span>'
        + '</button>'
        + (showRep
          ? '<div style="display:flex;flex-direction:column;gap:12px;margin-top:12px">'
            + '<div>'
            + '<div class="ea-cd-lbl">生成提示词</div>'
            + '<textarea id="eaCaseEditPrompt" rows="3" class="ea-textarea" placeholder="自动按该爆款结构复刻…">' + esc(draft.deconstructedPrompt || '') + '</textarea>'
            + '</div>'
            + ((Array.isArray(vr.comments) && vr.comments.length > 0)
              ? '<div style="font-size:11px;color:#71717a;line-height:1.6">评论热问：' + esc(vr.comments.slice(0, 4).join(' / ')) + '</div>'
              : '')
            + '</div>'
          : '')
        + '</div>'
        + '</div>'
        + '</div>'
        + '</div>'
        + '</div>';
    }

    function render() {
      var d = ui.data;
      if (ui.loading || !d) {
        container.innerHTML = '<div class="ea-root"><div class="ea-empty">正在加载商品卡工作台…</div></div>';
        return;
      }

      var curViewKey = ui.page + ':' + ui.tab + ':' + (ui.assetsSubTab || '') + ':' + (ui.activeProfileId || '') + ':' + (ui.activeNoteId || '') + ':' + (ui.activeVideoId || '') + ':' + ((ui.teDraft && ui.teDraft.id) || '');
      var sameView = (_lastRenderViewKey === curViewKey);
      var prevWinY = sameView
        ? ((typeof window !== 'undefined' && window.scrollY) || (typeof document !== 'undefined' && document.documentElement && document.documentElement.scrollTop) || 0)
        : 0;
      var prevContY = sameView ? (container.scrollTop || 0) : 0;
      var prevRootEl = (sameView && typeof container.querySelector === 'function') ? container.querySelector('.ea-root') : null;
      var prevRootY = prevRootEl ? (prevRootEl.scrollTop || 0) : 0;
      var prevAncestors = [];
      if (sameView) {
        var anc = container.parentElement;
        while (anc) {
          if (anc.scrollTop > 0) prevAncestors.push([anc, anc.scrollTop]);
          anc = anc.parentElement;
        }
      }
      var prevModalBody = (sameView && typeof container.querySelector === 'function') ? container.querySelector('.ea-modal-body') : null;
      var prevModalY = prevModalBody ? (prevModalBody.scrollTop || 0) : 0;
      _lastRenderViewKey = curViewKey;

      var rsiNoteRace = d.raceMetrics.filter(function (r) {
        if (!r || r.contentType === 'video' || r.videoId || r.douyinVideoId) return false;
        return r.contentType === 'note' || Boolean(r.noteId) || Boolean(r.douyinNoteId) || Boolean(r.xhsNoteId);
      });
      var totalExp = rsiNoteRace.reduce(function (s, r) { return s + (Number(r.exposure) || 0); }, 0);
      var totalOrders = rsiNoteRace.reduce(function (s, r) { return s + (Number(r.orders) || 0); }, 0);
      var pendingLaunchCount = d.queue.filter(function (q) {
        return q && q.publishStatus !== 'published' && q.publishStatus !== 'pending_claim' && q.contentType !== 'video' && !q.videoId && (q.contentType === 'note' || Boolean(q.noteId));
      }).length;
      var activeRaceCount = rsiNoteRace.filter(function (r) { return r.status !== '已下架'; }).length;

      var uiCfgNow = getUiCfg(d);
      var bodyContent = '';
      if (ui.page === 'product_detail') {
        bodyContent = renderProductDetail();

      } else if (ui.page === 'note_detail') {
        bodyContent = renderNoteDetail();
      } else if (ui.page === 'video_detail') {
        bodyContent = renderVideoDetail();

      } else {
        bodyContent = ui.tab === 'overview'
          ? renderOverviewTab(d)
          : (ui.tab === 'launch' || ui.tab === 'race'
            ? renderLaunchTab(d)
            : renderAssetsTab(d));
      }

      var activeFabGenCnt = ((ui.data && Array.isArray(ui.data.tasks)) ? ui.data.tasks : [])
        .filter(function (tk) { return tk && (tk.status === 'pending' || tk.status === 'running' || tk.status === 'waiting_auth'); })
        .length;
      var apTopState = (d && d.autopilot) || { enabled: false };

      var isHomeCanvas = ui.page === 'tabs' && ui.tab === 'overview';
      container.innerHTML = '<div class="ea-root">'
        + '<header class="ea-header"><div class="ea-header-in" style="height:48px">'
        + '<div class="ea-brand" id="eaAutopilotBar">'
        + (!isHomeCanvas
          ? '<button type="button" class="ea-btn ghost xs" data-tab="overview" style="padding:4px 8px;margin-right:2px">← 返回</button>'
          : '<div class="ea-logo" style="font-size:10px;letter-spacing:-.02em">RSI</div>')
        + '<button type="button" id="eaApToggleBtn" class="ea-ap-pill' + (apTopState.enabled ? ' on' : '') + '" title="点击管理或开启自动驾驶">'
        + '<span class="ea-ap-dot"></span><span>' + (apTopState.enabled ? '运行中' : '已暂停') + '</span></button>'
        + '</div>'
        + '<div class="ea-header-r">'
        + (activeFabGenCnt > 0
          ? '<button type="button" id="eaOpenQueueFab" class="ea-btn xs" style="border-color:#fecdd3;color:#be123c">队列 ' + activeFabGenCnt + '</button>'
          : '')
        + '<button type="button" id="eaOpenQuotaBtn" class="ea-btn ' + (ui.page === 'tabs' && ui.tab === 'assets' ? 'primary' : 'ghost') + ' xs">配置</button>'
        + '</div></div></header>'
        + '<main class="ea-main">' + bodyContent + '</main>'
        + renderTaskModal()
        + renderQueueModal()
        + renderQuotaModal(d)
        + renderApConfirmModal()
        + renderNoteQrModal()
        + renderMediaImportModal()
        + (ui.dailyPackQrModal ? renderDailyPackQrModal() : '')
        + renderMediaDetailModal()
        + renderCaseDetailModal()
        + renderImgPreviewModal()
        + (ui.toast
          ? '<div class="ea-toast"><span>' + esc(ui.toast.msg) + '</span>'
            + (ui.toast.onUndo ? '<button type="button" id="eaToastUndoBtn" class="ea-toast-undo">撤销</button>' : '')
            + '</div>'
          : '')
        + '</div>';
      autoResizeComposer(container.querySelector('#eaTaskPromptInput'));
      try {
        var liveVids = container.querySelectorAll('video.ea-auto-live, .ea-case-cover video');
        for (var lvi = 0; lvi < liveVids.length; lvi += 1) {
          var vEl = liveVids[lvi];
          vEl.muted = true;
          if (vEl.paused && typeof vEl.play === 'function') {
            var pr = vEl.play();
            if (pr && typeof pr.catch === 'function') pr.catch(function () {});
          }
        }
      } catch {}
      if (sameView) {
        var restoreScroll = function () {
          if (prevContY > 0) container.scrollTop = prevContY;
          var nextRootEl = typeof container.querySelector === 'function' ? container.querySelector('.ea-root') : null;
          if (nextRootEl && prevRootY > 0) nextRootEl.scrollTop = prevRootY;
          for (var ai = 0; ai < prevAncestors.length; ai += 1) {
            try { prevAncestors[ai][0].scrollTop = prevAncestors[ai][1]; } catch (_) {}
          }
          if (prevWinY > 0 && typeof window !== 'undefined' && typeof window.scrollTo === 'function') window.scrollTo(0, prevWinY);
          var nextModalBody = typeof container.querySelector === 'function' ? container.querySelector('.ea-modal-body') : null;
          if (nextModalBody && prevModalY > 0) nextModalBody.scrollTop = prevModalY;
        };
        restoreScroll();
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(restoreScroll);
      }
    }

    async function uploadSingleMediaAsset(file, importMode, registerMeta) {
      var res = await fetch(apiBase + '/media-assets/import', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Filename': encodeURIComponent(file.name || 'upload.bin'),
          'X-Import-Mode': importMode || 'auto',
          'X-Register-Meta': registerMeta === false ? '0' : '1',
        },
        body: file,
      });
      var json = await res.json();
      if (!res.ok || !json.ok) throw new Error((json && json.error) || ('导入失败 HTTP ' + res.status));
      return json.data;
    }

    // 规范化同名配对键：兼容 macOS NFD 中文、iPhone 编辑实况（IMG_E4170 ↔ IMG_4170）及 _cover/_live 后缀
    function normalizeMediaStem(filename) {
      var base = String(filename || '').normalize('NFC').trim().toLowerCase().replace(/\.[^.]+$/, '');
      base = base.replace(/[_-](?:cover|live|video|img)$/i, '');
      base = base.replace(/^img_e(\d+)$/i, 'img_$1');
      return base;
    }

    async function importMediaFilesBatch(fileList, opts) {
      var files = Array.from(fileList || []);
      if (files.length === 0) return [];
      var importMode = (opts && opts.importMode) || 'auto';
      var byStem = {};
      var singles = [];
      files.forEach(function (f) {
        var low = String(f.name || '').normalize('NFC').trim().toLowerCase();
        var isZip = low.endsWith('.pvt.zip') || low.endsWith('.zip');
        var isVid = /\.(mp4|mov|m4v|webm)$/i.test(low);
        var isImg = /\.(jpg|jpeg|png|webp|gif|heic|heif)$/i.test(low);
        if (isZip || (!isVid && !isImg)) {
          singles.push(f);
          return;
        }
        var stem = normalizeMediaStem(low);
        byStem[stem] = byStem[stem] || { img: null, vid: null };
        if (isImg && !byStem[stem].img) byStem[stem].img = f;
        else if (isVid && !byStem[stem].vid) byStem[stem].vid = f;
        else singles.push(f);
      });
      var results = [];
      var stems = Object.keys(byStem);
      for (var si = 0; si < stems.length; si += 1) {
        var pair = byStem[stems[si]];
        if (pair.img && pair.vid) {
          var imgRes = await uploadSingleMediaAsset(pair.img, 'auto', false);
          var vidRes = await uploadSingleMediaAsset(pair.vid, 'live', false);
          var liveId = 'med_' + String(vidRes.video || imgRes.image).replace(/[^a-zA-Z0-9._-]/g, '_');
          var mergedPayload = {
            image: imgRes.image || vidRes.image || '',
            video: vidRes.video || '',
            pvtZip: '',
            mediaType: 'live',
            title: String(pair.img.name || '').normalize('NFC').replace(/\.[^.]+$/, ''),
            tags: ['实况图'],
          };
          var regRes = await api('/media-assets/' + encodeURIComponent(liveId), { method: 'PATCH', body: mergedPayload });
          results.push((regRes && regRes.item) || Object.assign({ id: liveId }, mergedPayload));
        } else if (pair.img) {
          results.push(await uploadSingleMediaAsset(pair.img, importMode, true));
        } else if (pair.vid) {
          results.push(await uploadSingleMediaAsset(pair.vid, importMode, true));
        }
      }
      for (var fi = 0; fi < singles.length; fi += 1) {
        results.push(await uploadSingleMediaAsset(singles[fi], importMode, true));
      }
      return results;
    }

    // ── Event Delegation ─────────────────────────────────────────────────────
    function onClick(e) {
      var t = e.target;

      if (t.id === 'eaCaseModalBackdrop' || t.closest('#eaCloseCaseModal')) {
        ui.caseDetailModal = null; render(); return;
      }
      if (t.closest('#eaSaveCaseBtn') && ui.caseDetailModal && ui.caseDetailModal.draft) {
        var scModal = ui.caseDetailModal;
        var scDraft = scModal.draft;
        var scMedia = Array.isArray(scDraft.liveMedia) ? scDraft.liveMedia.filter(function (m) { return m && (m.image || m.video); }) : [];
        if (scMedia.length === 0) { showToast('案例至少保留 1 张图片或实况'); return; }
        var scImages = scMedia.map(function (m) { return m.image || '001.jpg'; });
        var scHasLive = scMedia.some(function (m) { return Boolean(m.video || m.isLive); });
        var scTags = String(scDraft.hashtagsText || '')
          .split(/[\s,，、#]+/)
          .map(function (x) { return x.trim(); })
          .filter(Boolean)
          .slice(0, 12);
        scModal.saving = true;
        render();
        api('/viral-refs/' + encodeURIComponent(scModal.id), {
          method: 'PATCH',
          body: {
            title: String(scDraft.title || '').trim() || '未命名案例',
            body: String(scDraft.body || '').trim(),
            hashtags: scTags,
            deconstructedPrompt: String(scDraft.deconstructedPrompt || '').trim(),
            images: scImages,
            imageUrl: scImages[0] || '',
            liveMedia: scMedia,
            hasLivePhoto: scHasLive,
          },
        }).then(function () {
          if (ui.caseDetailModal && ui.caseDetailModal.id === scModal.id) {
            ui.caseDetailModal.saving = false;
            ui.caseDetailModal.dirty = false;
          }
          showToast('已保存案例修改');
          return loadState();
        }).catch(function (err) {
          if (ui.caseDetailModal && ui.caseDetailModal.id === scModal.id) {
            ui.caseDetailModal.saving = false;
          }
          showToast('保存失败：' + err.message);
          render();
        });
        return;
      }
      var delCaseSlideBtn = t.closest('[data-del-case-slide]');
      if (delCaseSlideBtn && ui.caseDetailModal && ui.caseDetailModal.draft) {
        e.stopPropagation();
        var cdMedia = ui.caseDetailModal.draft.liveMedia || [];
        if (cdMedia.length <= 1) { showToast('案例至少保留 1 张配图'); return; }
        var delIdx = Number(delCaseSlideBtn.dataset.delCaseSlide);
        cdMedia.splice(delIdx, 1);
        ui.caseDetailModal.slideIdx = Math.max(0, Math.min(Number(ui.caseDetailModal.slideIdx || 0), cdMedia.length - 1));
        ui.caseDetailModal.dirty = true;
        render(); return;
      }
      if (t.closest('#eaCaseAddSlideBtn') && ui.caseDetailModal && ui.caseDetailModal.draft) {
        var addCaseInput = container.querySelector('#eaCaseAddSlideInput');
        if (addCaseInput) addCaseInput.click();
        return;
      }
      if (t.closest('#eaCaseReplaceSlideBtn') && ui.caseDetailModal && ui.caseDetailModal.draft) {
        var repCaseInput = container.querySelector('#eaCaseReplaceSlideInput');
        if (repCaseInput) repCaseInput.click();
        return;
      }
      if (t.closest('#eaToggleCaseRepInfo') && ui.caseDetailModal) {
        ui.caseDetailModal.showRepInfo = !ui.caseDetailModal.showRepInfo; render(); return;
      }
      var caseSlideDot = t.closest('[data-case-slide-idx]');
      if (caseSlideDot && ui.caseDetailModal) {
        ui.caseDetailModal.slideIdx = Number(caseSlideDot.dataset.caseSlideIdx || 0); render(); return;
      }
      if ((t.closest('#eaCaseModalPrev') || t.closest('#eaCaseModalNext')) && ui.caseDetailModal) {
        var cmLen = (ui.caseDetailModal.draft && Array.isArray(ui.caseDetailModal.draft.liveMedia) && ui.caseDetailModal.draft.liveMedia.length) || 1;
        var delta = t.closest('#eaCaseModalPrev') ? -1 : 1;
        ui.caseDetailModal.slideIdx = (Number(ui.caseDetailModal.slideIdx || 0) + delta + cmLen) % cmLen;
        render(); return;
      }
      var delCaseTopBtn = t.closest('[data-del-case]');
      if (delCaseTopBtn) {
        e.stopPropagation();
        var delCidTop = delCaseTopBtn.dataset.delCase;
        api('/viral-refs/' + encodeURIComponent(delCidTop), { method: 'DELETE' }).then(function () {
          if (ui.caseDetailModal && ui.caseDetailModal.id === delCidTop) ui.caseDetailModal = null;
          showToast('已删除案例');
          loadState();
        }).catch(function (err) { showToast(err.message); });
        return;
      }
      var repCaseTopBtn = t.closest('[data-replicate-case]');
      if (repCaseTopBtn) {
        e.stopPropagation();
        var rcVrTop = getViral(repCaseTopBtn.dataset.replicateCase);
        if (rcVrTop) {
          ui.caseDetailModal = null;
          openTaskModal({
            command: 'generate_image',
            heading: '复刻爆款图文',
            badge: rcVrTop.title,
            prompt: rcVrTop.deconstructedPrompt || ('复刻爆款图文「' + rcVrTop.title + '」结构与标签策略，替换为本品卖点'),
            contextRefs: {
              contentType: 'note',
              viralRefId: rcVrTop.id,
              contentAngle: (rcVrTop.blueprint && rcVrTop.blueprint.angleType) || '',
            },
          });
        }
        return;
      }
      var caseModeBtn = t.closest('[data-case-media-mode]');
      if (caseModeBtn && ui.caseDetailModal) {
        ui.caseDetailModal.mediaMode = caseModeBtn.dataset.caseMediaMode === 'image' ? 'image' : 'live';
        render(); return;
      }
      var openCaseTopBtn = t.closest('[data-open-case]');
      if (openCaseTopBtn) {
        openCaseDetailModalById(openCaseTopBtn.dataset.openCase);
        return;
      }
      var caseMediaBtn = t.closest('[data-case-media]');
      if (caseMediaBtn) {
        ui.caseMediaFilter = caseMediaBtn.dataset.caseMedia || 'all';
        render();
        return;
      }

      if (t.id === 'eaImgPreviewBackdrop' || t.closest('#eaCloseImgPreview')) {
        ui.imgPreview = null; render(); return;
      }
      if (t.closest('#eaImgPreviewPrev') && ui.imgPreview && ui.imgPreview.items.length > 1) {
        ui.imgPreview.index = (ui.imgPreview.index - 1 + ui.imgPreview.items.length) % ui.imgPreview.items.length;
        render(); return;
      }
      if (t.closest('#eaImgPreviewNext') && ui.imgPreview && ui.imgPreview.items.length > 1) {
        ui.imgPreview.index = (ui.imgPreview.index + 1) % ui.imgPreview.items.length;
        render(); return;
      }

      var tabBtn = t.closest('[data-tab]');
      if (tabBtn) { ui.page = 'tabs'; ui.tab = tabBtn.dataset.tab; render(); return; }

      var gotoTabBtn = t.closest('[data-goto-tab]');
      if (gotoTabBtn) { ui.page = 'tabs'; ui.tab = gotoTabBtn.dataset.gotoTab; render(); return; }

      var launchSub = t.closest('[data-launch-sub]');
      if (launchSub) { ui.launchSub = launchSub.dataset.launchSub; render(); return; }

      var launchStageBtn = t.closest('[data-launch-stage]');
      if (launchStageBtn) {
        ui.page = 'tabs';
        ui.tab = 'launch';
        ui.launchSub = launchStageBtn.dataset.launchStage === 'published' ? 'published' : 'pending';
        render();
        return;
      }

      var gotoLaunchStageBtn = t.closest('[data-goto-launch-stage]');
      if (gotoLaunchStageBtn) {
        ui.page = 'tabs';
        ui.tab = 'launch';
        ui.launchSub = gotoLaunchStageBtn.dataset.gotoLaunchStage === 'published' ? 'published' : 'pending';
        if (gotoLaunchStageBtn.dataset.gotoRaceView) {
          ui.raceView = gotoLaunchStageBtn.dataset.gotoRaceView;
        }
        render();
        return;
      }

      var gotoAssetsSubBtn = t.closest('[data-goto-assets-sub]');
      if (gotoAssetsSubBtn) {
        ui.page = 'tabs';
        ui.tab = 'assets';
        ui.assetsSubTab = gotoAssetsSubBtn.dataset.gotoAssetsSub || 'media';
        render();
        return;
      }

      if (t.closest('#eaDashOpenQueueBtn')) {
        ui.queueDrawerOpen = true;
        render();
        return;
      }

      if (t.closest('#eaDashSyncBtn')) {
        var syncHasXhs = hasPlatform('xhs');
        var syncHasDy = hasPlatform('douyin');
        var syncPlatId = (syncHasXhs && !syncHasDy) ? 'xhs' : ((!syncHasXhs && syncHasDy) ? 'douyin' : '');
        var syncPlatText = syncPlatId === 'xhs' ? '小红书' : (syncPlatId === 'douyin' ? '抖音' : '小红书 / 抖音');
        var syncPromptPlat = syncPlatId === 'xhs' ? '小红书' : (syncPlatId === 'douyin' ? '抖音' : '小红书与抖音');
        openTaskModal({
          command: 'fetch_metrics',
          heading: '同步数据',
          badge: syncPlatText + '图文数据同步',
          prompt: '连接 Ego (Lite) 抓取' + syncPromptPlat + '图文曝光/赞藏/出单数据并回写赛马榜',
          contextRefs: syncPlatId ? { contentType: 'note', platform: syncPlatId } : { contentType: 'note' },
        });
        return;
      }

      var launchTypeBtn = t.closest('[data-launch-type]');
      if (launchTypeBtn) { ui.launchType = launchTypeBtn.dataset.launchType; render(); return; }

      var raceSub = t.closest('[data-race-sub]');
      if (raceSub) { ui.raceSub = raceSub.dataset.raceSub; render(); return; }

      var raceViewBtn = t.closest('[data-race-view]');
      if (raceViewBtn) { ui.raceView = raceViewBtn.dataset.raceView; render(); return; }

      if (t.closest('#eaAddRedlineBtn')) {
        var rlPhraseEl = container.querySelector('#eaRedlinePhraseInput');
        var rlReasonEl = container.querySelector('#eaRedlineReasonInput');
        var rlPhrase = rlPhraseEl ? String(rlPhraseEl.value || '').trim() : '';
        var rlReason = rlReasonEl ? String(rlReasonEl.value || '').trim() : '';
        if (!rlPhrase) { showToast('请输入需要永久禁用的违规表达'); return; }
        api('/redlines', { method: 'POST', body: { phrase: rlPhrase, reason: rlReason } })
          .then(function () { showToast('已加入合规红线清单（全局 0-Token 拦截）'); return loadState(); })
          .catch(function (err) { showToast(err.message); });
        return;
      }

      var delRedlineBtn = t.closest('[data-del-redline]');
      if (delRedlineBtn) {
        api('/redlines/' + encodeURIComponent(delRedlineBtn.dataset.delRedline), { method: 'DELETE' })
          .then(function () { showToast('已移除该红线词'); return loadState(); })
          .catch(function (err) { showToast(err.message); });
        return;
      }

      if (t.closest('#eaAddFactorBtn')) {
        var fScopeEl = container.querySelector('#eaFactorScopeSel');
        var fLockEl = container.querySelector('#eaFactorLockSel');
        var fDirEl = container.querySelector('#eaFactorDirectiveInput');
        var fDir = fDirEl ? String(fDirEl.value || '').trim() : '';
        if (!fDir) { showToast('请输入提示词因子内容'); return; }
        api('/prompt-factors', {
          method: 'POST',
          body: {
            scope: fScopeEl ? fScopeEl.value : 'copy',
            locked: fLockEl ? fLockEl.value : 'pin',
            label: fDir.slice(0, 28),
            directive: fDir,
          },
        }).then(function () { showToast('已登记提示词进化因子'); return loadState(); })
          .catch(function (err) { showToast(err.message); });
        return;
      }

      var lockFactorBtn = t.closest('[data-lock-factor]');
      if (lockFactorBtn) {
        var lMode = lockFactorBtn.dataset.lockMode || 'none';
        api('/prompt-factors/' + encodeURIComponent(lockFactorBtn.dataset.lockFactor) + '/lock', {
          method: 'PATCH',
          body: { mode: lMode },
        }).then(function () {
          showToast(lMode === 'pin' ? '已锁定为正向因子' : (lMode === 'ban' ? '已禁用为负向避坑因子' : '已恢复自动置信度结算'));
          return loadState();
        }).catch(function (err) { showToast(err.message); });
        return;
      }

      var delFactorBtn = t.closest('[data-del-factor]');
      if (delFactorBtn) {
        api('/prompt-factors/' + encodeURIComponent(delFactorBtn.dataset.delFactor), { method: 'DELETE' })
          .then(function () { showToast('已删除该因子'); return loadState(); })
          .catch(function (err) { showToast(err.message); });
        return;
      }

      var chaseBtn = t.closest('[data-chase-winner]');
      if (chaseBtn) {
        var winRace = (ui.data && ui.data.raceMetrics || []).find(function (r) { return r.id === chaseBtn.dataset.chaseWinner; });
        if (winRace) {
          if (winRace.winnerArchived) {
            showToast(winRace.winnerArchiveReason || '该赢家已触达止损线并归档，请换新组合');
            return;
          }
          var nextAxis = chaseBtn.dataset.nextAxis || winRace.winnerNextAxis || 'hook';
          var isVidW = winRace.contentType === 'video' || Boolean(winRace.videoId);
          var isNoteW = !isVidW && (winRace.contentType === 'note' || Boolean(winRace.noteId));
          var profW = getProfile(winRace.baseProfileId);
          var scW = profW && Array.isArray(profW.sceneImages)
            ? profW.sceneImages.find(function (s) { return s.id === winRace.sceneId; })
            : null;
          var hasScBg = Boolean(scW && (scW.image || scW.bgSceneRefId));
          var baseRefs = {
            profileId: winRace.baseProfileId,
            sceneId: winRace.sceneId || '',
            sceneImageId: winRace.sceneId || '',
            variantId: winRace.variantId || '',
            topic: winRace.topic || winRace.sceneName || '',
            sellingPoint: winRace.sellingPoint || '',
            comboKey: winRace.comboKey || '',
            parentWinnerRaceId: winRace.id,
            loopAction: 'chase_variant',
            variantAxis: nextAxis,
            imageEditMode: isVidW ? (nextAxis === 'visual' && hasScBg ? 'bg_only' : 'copy_only') : 'copy_only',
          };
          var badgeW = '锁死：' + (winRace.topic || winRace.sceneName || '选题') + ' × ' + (winRace.sellingPoint || '卖点') + ' · GPM ¥' + Number(winRace.gpm || 0).toFixed(1);
          if (isVidW) {
            openVideoGenModal(winRace.baseProfileId, {
              heading: '追赢家变体（单变量）',
              badge: badgeW,
              contextRefs: Object.assign({}, baseRefs, { contentType: 'video', videoMode: nextAxis === 'hook' ? 'cover_only' : 'ai_seedance' }),
            });
          } else if (isNoteW) {
            openNoteGenModal(winRace.baseProfileId, {
              heading: '追赢家变体（单变量）',
              badge: badgeW,
              contextRefs: Object.assign({}, baseRefs, { contentType: 'note', imageMode: nextAxis === 'hook' ? 'cover_only' : 'ai_ugc' }),
            });
          } else {
            openTaskModal({
              command: 'generate_image',
              heading: '追赢家变体（单变量）',
              badge: badgeW,
              profileId: winRace.baseProfileId,
              prompt: '',
              contextRefs: Object.assign({}, baseRefs, { contentType: 'card', imageScope: nextAxis === 'hook' ? 'first' : 'all' }),
            });
          }
        }
        return;
      }

      var switchBtn = t.closest('[data-switch-combo]');
      if (switchBtn) {
        var loseRace = (ui.data && ui.data.raceMetrics || []).find(function (r) { return r.id === switchBtn.dataset.switchCombo; });
        if (loseRace) {
          var profL = getProfile(loseRace.baseProfileId);
          var scListL = (profL && Array.isArray(profL.sceneImages)) ? profL.sceneImages : [];
          var nextSc = scListL.find(function (s) { return s && s.id && s.id !== loseRace.sceneId; }) || null;
          var nextVar = nextSc && Array.isArray(nextSc.variants) ? (nextSc.variants.find(function (v) { return v.id === nextSc.activeVariantId; }) || nextSc.variants[0]) : null;
          var ctL = loseRace.contentType === 'video' ? 'video' : (loseRace.contentType === 'note' ? 'note' : 'card');
          var swRefs = {
            profileId: loseRace.baseProfileId,
            contentType: ctL,
            loopAction: 'switch_combo',
            avoidComboKey: loseRace.comboKey || '',
            sceneId: nextSc ? nextSc.id : '',
            sceneImageId: nextSc ? nextSc.id : '',
            variantId: nextVar ? nextVar.id : '',
            sellingPoint: nextSc ? (nextSc.sellingPoint || '') : '',
            imageEditMode: 'copy_only',
          };
          var swBadge = nextSc
            ? ('新组合：' + (nextSc.sellingPoint || (profL && profL.sellingPoints && profL.sellingPoints[0]) || '卖点') + ' × ' + nextSc.scene)
            : '换新卖点×场景组合';
          if (ctL === 'video') openVideoGenModal(loseRace.baseProfileId, { heading: '换新组合生成视频', badge: swBadge, contextRefs: swRefs });
          else if (ctL === 'note') openNoteGenModal(loseRace.baseProfileId, { heading: '换新组合生成图文', badge: swBadge, contextRefs: swRefs });
          else openTaskModal({ command: 'generate_image', heading: '换新组合生成商品卡', badge: swBadge, profileId: loseRace.baseProfileId, prompt: '', contextRefs: Object.assign({ imageScope: 'all' }, swRefs) });
        }
        return;
      }

      var migrateBtn = t.closest('[data-migrate-winner]');
      if (migrateBtn) {
        var srcWin = (ui.data && ui.data.raceMetrics || []).find(function (r) { return r.id === migrateBtn.dataset.migrateWinner; });
        var targetCarrier = migrateBtn.dataset.migrateCarrier === 'video' ? 'video' : 'note';
        if (srcWin) {
          var profM = getProfile(srcWin.baseProfileId);
          var scM = profM && Array.isArray(profM.sceneImages)
            ? profM.sceneImages.find(function (s) { return s.id === srcWin.sceneId; })
            : null;
          var migRefs = {
            profileId: srcWin.baseProfileId,
            contentType: targetCarrier,
            sceneId: srcWin.sceneId || '',
            sceneImageId: srcWin.sceneId || '',
            variantId: srcWin.variantId || '',
            sellingPoint: srcWin.sellingPoint || '',
            comboKey: srcWin.comboKey || '',
            loopAction: 'migrate_winner',
            imageEditMode: 'copy_only',
          };
          var migBadge = '赢家迁移：' + (srcWin.sellingPoint || '卖点') + ' × ' + (srcWin.sceneName || '场景') + '（GPM ¥' + Number(srcWin.gpm || 0).toFixed(1) + '）';
          if (targetCarrier === 'video') openVideoGenModal(srcWin.baseProfileId, { heading: '赢家组合迁移视频', badge: migBadge, contextRefs: migRefs });
          else openNoteGenModal(srcWin.baseProfileId, { heading: '赢家组合迁移图文', badge: migBadge, contextRefs: migRefs });
        }
        return;
      }

      var raceTypeBtn = t.closest('[data-race-type]');
      if (raceTypeBtn) { ui.raceType = raceTypeBtn.dataset.raceType; render(); return; }

      var funnelChBtn = t.closest('[data-funnel-ch]');
      if (funnelChBtn) { ui.funnelChannel = funnelChBtn.dataset.funnelCh || 'all'; render(); return; }

      var raceFilter = t.closest('[data-race-filter]');
      if (raceFilter) { ui.raceFilter = raceFilter.dataset.raceFilter; render(); return; }

      var prodSub = t.closest('[data-prod-sub]');
      if (prodSub) { ui.prodSub = prodSub.dataset.prodSub; render(); return; }

      if (t.closest('#eaOpenQuotaBtn')) {
        openConfigPage();
        return;
      }
      var cfgModelTabBtn = t.closest('[data-cfg-model-tab]');
      if (cfgModelTabBtn) {
        ensureCfgDraft().modelTab = cfgModelTabBtn.dataset.cfgModelTab || 'copy';
        render();
        return;
      }
      var cfgPromptTabBtn = t.closest('[data-cfg-prompt-tab]');
      if (cfgPromptTabBtn) {
        ensureCfgDraft().promptTab = cfgPromptTabBtn.dataset.cfgPromptTab || 'liveNoteCopy';
        render();
        return;
      }
      if (t.closest('#eaResetCopyPromptBtn')) {
        var draftP = ensureCfgDraft();
        var activePKey = draftP.promptTab || 'liveNoteCopy';
        if (!draftP.copyPrompts) draftP.copyPrompts = {};
        draftP.copyPrompts[activePKey] = '';
        showToast('已恢复默认提示词，点「保存」生效');
        render();
        return;
      }
      if (t.closest('#eaSaveCopyPromptsBtn')) {
        var draftPSave = ensureCfgDraft();
        api('/quota', {
          method: 'PATCH',
          body: {
            copyPrompts: draftPSave.copyPrompts || {},
          },
        }).then(function () {
          ui.cfgDraft = null;
          showToast('文案提示词已保存');
          loadState();
        }).catch(function (err) { showToast(err.message); });
        return;
      }
      if (t.closest('#eaSaveQuotaBtn')) {
        var draftCfg = ensureCfgDraft();
        var qOut = draftCfg.quota || (ui.data && ui.data.quota) || {};
        var mcOut = draftCfg.modelConfig || (ui.data && ui.data.modelConfig) || {};
        var ucOut = draftCfg.uiConfig || getUiCfg(ui.data);
        api('/quota', {
          method: 'PATCH',
          body: {
            dailyCardLimit: Number(qOut.dailyCardLimit || 3),
            cleanDays: Number(qOut.cleanDays || 7),
            dailyPublishLimit: Number(qOut.dailyPublishLimit || 20),
            dailyDelistLimit: Number(qOut.dailyDelistLimit || 20),
            modelConfig: mcOut,
            uiConfig: ucOut,
          },
        }).then(function () {
          ui.cfgDraft = null;
          showToast('模型配置已保存');
          loadState();
        }).catch(function (err) { showToast(err.message); });
        return;
      }

      if (t.closest('#eaOpenGenBtn')) {
        var firstMain = ui.data.baseProfiles.find(function (p) { return p.cardType === '主卡'; }) || ui.data.baseProfiles[0];
        openTaskModal({
          command: 'generate_image',
          heading: '生成商品卡',
          badge: firstMain ? firstMain.shortTitle : '纯商品卡',
          profileId: firstMain ? firstMain.id : undefined,
          prompt: '按已出单爆款生成 1 张新主图并组装商品卡，避开零曝光词',
        });
        return;
      }

      if (t.closest('#eaDashRestoreStripBtn')) {
        var restoreItems = (ui.data && Array.isArray(ui.data.queue) ? ui.data.queue : []).filter(function (q) {
          return q && q.publishStatus !== 'published' && q.publishStatus !== 'pending_claim' && q.checked === false && (q.contentType === 'note' || Boolean(q.noteId));
        });
        if (!restoreItems.length) { loadState(); return; }
        Promise.all(restoreItems.map(function (q) {
          return api('/queue/' + encodeURIComponent(q.id), { method: 'PATCH', body: { checked: true } });
        })).then(function () {
          showToast('已恢复 ' + restoreItems.length + ' 篇待发布笔记到首页清单');
          loadState();
        }).catch(function (err) { showToast(err.message); });
        return;
      }

      if (t.closest('#eaBatchReassembleBtn') && !ui.batchReassembleState) {
        var allPendingNotesQ = (ui.data && Array.isArray(ui.data.queue) ? ui.data.queue : []).filter(function (q) {
          return q && q.publishStatus !== 'published' && q.publishStatus !== 'pending_claim' && q.contentType !== 'video' && !q.videoId && (q.contentType === 'note' || Boolean(q.noteId));
        });
        var checkedPendingQ = allPendingNotesQ.filter(function (q) { return q.checked !== false; });
        var targetQ = checkedPendingQ.length > 0 ? checkedPendingQ : allPendingNotesQ;
        var seenNids = {};
        var targetNoteIds = [];
        targetQ.forEach(function (q) {
          var nid = String(q.noteId || q.refId || '').trim();
          if (nid && !seenNids[nid]) {
            seenNids[nid] = true;
            targetNoteIds.push(nid);
          }
        });
        if (!targetNoteIds.length) {
          showToast('暂无可重组装的待发笔记');
          return;
        }
        ui.batchReassembleState = { done: 0, total: targetNoteIds.length, ok: 0, fail: 0 };
        render();
        (function runNextReassemble(idx) {
          if (idx >= targetNoteIds.length) {
            var stFin = ui.batchReassembleState || { ok: 0, fail: 0, total: targetNoteIds.length };
            ui.batchReassembleState = null;
            showToast('批量重组装完成：成功 ' + stFin.ok + ' / 共 ' + stFin.total + ' 篇' + (stFin.fail ? ('（失败 ' + stFin.fail + ' 篇）') : ''), stFin.fail > 0 && stFin.ok === 0);
            loadState();
            return;
          }
          api('/notes/' + encodeURIComponent(targetNoteIds[idx]) + '/reassemble', { method: 'POST', body: {} })
            .then(function () {
              if (ui.batchReassembleState) {
                ui.batchReassembleState.done += 1;
                ui.batchReassembleState.ok += 1;
              }
              render();
              runNextReassemble(idx + 1);
            })
            .catch(function () {
              if (ui.batchReassembleState) {
                ui.batchReassembleState.done += 1;
                ui.batchReassembleState.fail += 1;
              }
              render();
              runNextReassemble(idx + 1);
            });
        })(0);
        return;
      }

      if (t.closest('#eaBatchPublishBtn')) {
        var selItems = ui.data.queue.filter(function (q) {
          if (!q.checked || q.publishStatus === 'published' || q.publishStatus === 'pending_claim') return false;
          if (q.contentType === 'video' || q.videoId) return false;
          if (!(q.contentType === 'note' || Boolean(q.noteId))) return false;
          if (ui.launchType === 'live' || ui.launchType === 'note') {
            var ln = q.noteId ? getNote(q.noteId) : null;
            var isLive = Boolean(ln && Array.isArray(ln.liveMedia) && ln.liveMedia.some(function (m) { return m && m.video; }));
            return ui.launchType === 'live' ? isLive : !isLive;
          }
          return true;
        });
        if (!selItems.length) { showToast('请至少勾选 1 条待发布图文'); return; }
        var batchInfo = describeQueueBatch(selItems);
        var selIds = selItems.map(function (q) { return q.id; });
        openTaskModal({
          command: 'publish_product',
          heading: '发布图文',
          badge: '已选 ' + batchInfo.summary,
          prompt: '通过 Ego (Lite) 打开小红书千帆发布已勾选的 ' + batchInfo.summary + '（静态图文）',
          contextRefs: { queueIds: selIds, publishPlatform: firstCapPlatform(['card.publish', 'note.publish', 'video.publish']) },
        });
        return;
      }

      var cancelQueueBtn = t.closest('[data-cancel-queue]');
      if (cancelQueueBtn) {
        var cancelQid = cancelQueueBtn.dataset.cancelQueue;
        api('/queue/' + encodeURIComponent(cancelQid) + '/cancel', { method: 'POST' }).then(function (res) {
          var sids = (res && Array.isArray(res.cancelledSessionIds)) ? res.cancelledSessionIds : [];
          if (dshBridge && typeof dshBridge.cancelSession === 'function') {
            sids.forEach(function (sid) { dshBridge.cancelSession(sid); });
          }
          showToast('已取消发布任务，条目已恢复待发布');
          loadState();
        }).catch(function (err) { showToast('取消失败：' + err.message); });
        return;
      }

      var cancelGenTaskBtn = t.closest('[data-cancel-gen-task]');
      if (cancelGenTaskBtn) {
        var cTkId = cancelGenTaskBtn.dataset.cancelGenTask;
        api('/tasks/' + encodeURIComponent(cTkId) + '/cancel', { method: 'POST' }).then(function () {
          showToast('已取消生成任务');
          loadState();
        }).catch(function (err) { showToast('取消失败：' + err.message); });
        return;
      }

      if (t.closest('#eaToggleNoteQueueBtn') || t.closest('#eaOpenQueueFab')) {
        ui.queueModalOpen = !ui.queueModalOpen;
        if (ui.queueModalOpen) loadState();
        render();
        return;
      }
      if (t.closest('#eaCloseQueueModalBtn') || t.id === 'eaQueueBackdrop') {
        ui.queueModalOpen = false;
        render();
        return;
      }

      var openMainSessBtn = t.closest('[data-open-main-session]');
      if (openMainSessBtn) {
        var msId = openMainSessBtn.dataset.openMainSession;
        if (msId && dshBridge && dshBridge.openMainSession) {
          dshBridge.openMainSession(msId);
        }
        return;
      }

      var retryFailedBtn = t.closest('[data-retry-failed-task]');
      if (retryFailedBtn) {
        var rTaskId = retryFailedBtn.dataset.retryFailedTask;
        if (rTaskId) {
          api('/tasks/' + encodeURIComponent(rTaskId) + '/resume', { method: 'POST', body: { runScript: true } })
            .then(function () { showToast('已重新提交排队执行'); return loadState(); })
            .catch(function (err) { showToast('重试失败：' + err.message); });
        }
        return;
      }

      var openTaskSessBtn = t.closest('[data-open-task-session]');
      if (openTaskSessBtn) {
        var tkId = openTaskSessBtn.dataset.openTaskSession;
        var foundTk = (ui.data.tasks || []).find(function (x) { return x.taskId === tkId; });
        if (foundTk) {
          ui.queueModalOpen = false;
          openTaskModal({ command: foundTk.command, heading: '任务会话', badge: foundTk.taskId, prompt: foundTk.prompt, existingTask: foundTk });
        }
        return;
      }

      var resetQueueBtn = t.closest('[data-reset-queue]');
      if (resetQueueBtn) {
        api('/queue/' + encodeURIComponent(resetQueueBtn.dataset.resetQueue), {
          method: 'PATCH',
          body: { publishStatus: 'ready', publishError: '', checked: true },
        }).then(function () {
          showToast('已重置为待发布');
          loadState();
        }).catch(function (err) { showToast(err.message); });
        return;
      }

      var resumeQueueBtn = t.closest('[data-resume-queue]');
      if (resumeQueueBtn) {
        var qid = resumeQueueBtn.dataset.resumeQueue;
        var waitingTask = (ui.data.tasks || []).find(function (tk) { return tk.status === 'waiting_auth'; });
        if (waitingTask) {
          api('/tasks/' + encodeURIComponent(waitingTask.taskId) + '/resume', { method: 'POST' }).then(function (tk) {
            openTaskModal({ command: 'publish_product', heading: '继续发布', badge: tk.taskId, prompt: tk.prompt, existingTask: tk });
            loadState();
          }).catch(function (err) { showToast(err.message); });
        } else {
          var resItem = ui.data.queue.find(function (q) { return q.id === qid; });
          var resTypeLbl = getItemContentType(resItem) === 'video' ? '带货视频' : (getItemContentType(resItem) === 'note' ? '带货图文' : '商品卡');
          openTaskModal({ command: 'publish_product', heading: '继续发布', badge: (resItem && resItem.title) || qid, prompt: '断点续跑发布' + resTypeLbl + ' ' + qid, contextRefs: { queueIds: [qid] } });
        }
        return;
      }

      var retryQueueBtn = t.closest('[data-retry-queue]');
      if (retryQueueBtn) {
        var rqId = retryQueueBtn.dataset.retryQueue;
        var rqItem = ui.data.queue.find(function (q) { return q.id === rqId; });
        var rqTypeLbl = getItemContentType(rqItem) === 'video' ? '带货视频' : (getItemContentType(rqItem) === 'note' ? '带货图文' : '商品卡');
        openTaskModal({ command: 'publish_product', heading: '重试发布', badge: (rqItem && rqItem.title) || rqId, prompt: '重试发布' + rqTypeLbl + ' ' + rqId, contextRefs: { queueIds: [rqId] } });
        return;
      }

      var dashUncheckBtn = t.closest('[data-dash-uncheck-queue]');
      if (dashUncheckBtn) {
        e.stopPropagation();
        var unchkId = dashUncheckBtn.dataset.dashUncheckQueue;
        api('/queue/' + encodeURIComponent(unchkId), { method: 'PATCH', body: { checked: false } }).then(function () {
          loadState();
          showToast('已移出今日待发清单（保留在待发布列表）', function () {
            api('/queue/' + encodeURIComponent(unchkId), { method: 'PATCH', body: { checked: true } }).then(loadState);
          });
        }).catch(function (err) { showToast(err.message); });
        return;
      }

      var delQueueBtn = t.closest('[data-del-queue]');
      if (delQueueBtn) {
        e.stopPropagation();
        var delId = delQueueBtn.dataset.delQueue;
        var idx = ui.data.queue.findIndex(function (q) { return q.id === delId; });
        api('/queue/' + encodeURIComponent(delId), { method: 'DELETE' }).then(function (removed) {
          loadState();
          showToast('已删除该待发布图文', function () {
            api('/queue/restore', { method: 'POST', body: { item: removed, index: idx } }).then(loadState);
          });
        }).catch(function (err) { showToast(err.message); });
        return;
      }

      if (t.closest('#eaToggleAdvGenBtn') && ui.taskModal) {
        ui.taskModal.showAdvanced = !ui.taskModal.showAdvanced;
        render();
        return;
      }

      if (t.closest('#eaPeGenCopyPackBtn') && ui.peDraft) {
        runGenerateCopyPack({
          profileId: ui.peDraft.id,
          product: ui.peDraft.shortTitle || ui.peDraft.title || '',
          sellingPoints: Array.isArray(ui.peDraft.sellingPoints) ? ui.peDraft.sellingPoints : [],
        });
        return;
      }

      if (t.closest('#eaGenCopyPackBtn')) {
        runGenerateCopyPack({
          profileId: ui.copyProfileId,
          product: ui.copyProductInput,
          sellingPoints: ui.copyPointsInput,
        });
        return;
      }

      if (t.closest('#eaModalGenCopyBtn') && ui.taskModal) {
        var mProfChip = (ui.taskModal.chips || []).find(function (c) { return c.type === 'profile' && c.id; });
        var mPid = (ui.taskModal.contextRefs && ui.taskModal.contextRefs.profileId)
          || (mProfChip && mProfChip.id)
          || (ui.data && ui.data.baseProfiles && ui.data.baseProfiles[0] && ui.data.baseProfiles[0].id)
          || '';
        if (!mPid || ui.peScenePlanning) return;
        ui.peScenePlanning = true;
        render();
        api('/profiles/' + encodeURIComponent(mPid) + '/plan-scenes-copy', {
          method: 'POST',
          body: { count: 3 },
        }).then(function (res) {
          ui.peScenePlanning = false;
          return loadState().then(function () {
            if (ui.taskModal && res && Array.isArray(res.sceneImages) && res.sceneImages[0]) {
              var firstSc = res.sceneImages[0];
              var firstVar = Array.isArray(firstSc.variants) && firstSc.variants[0];
              if (firstVar) {
                ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
                ui.taskModal.contextRefs.sceneId = firstSc.id;
                if (!ui.taskModal.contextRefs.sceneImageId) {
                  ui.taskModal.contextRefs.sceneImageId = firstSc.sceneLibraryId || firstSc.id;
                }
                ui.taskModal.contextRefs.variantId = firstVar.id;
                ui.taskModal.contextRefs.copyPackId = '';
                ui.taskModal.contextRefs.copyAssetId = '';
              }
            }
            showToast('✓ 已 0 积分策划 3 个使用场景与 FABE 5图/图文/视频文案');
            render();
            refreshModalPromptPreview();
          });
        }).catch(function (err) {
          ui.peScenePlanning = false;
          showToast(err.message);
          render();
        });
        return;
      }



      if (t.closest('#eaBackFromCopy')) {
        if (ui.copyReturnProfileId && getProfile(ui.copyReturnProfileId)) {
          openProductDetail(ui.copyReturnProfileId, ui.returnTab || 'assets');
          ui.peSubTab = 'copy';
          render();
          return;
        }
        ui.page = 'tabs';
        ui.tab = 'assets';
        render();
        return;
      }

      var cpDetailTypeBtn = t.closest('[data-copy-detail-type]');
      if (cpDetailTypeBtn) {
        ui.copyDetailType = cpDetailTypeBtn.dataset.copyDetailType || 'all';
        render();
        return;
      }

      if (t.closest('#eaRsiEvolveBtn') && !ui.rsiEvolving) {
        ui.rsiEvolving = true;
        render();
        api('/rsi/evolve', { method: 'POST', body: { autoStart: true } }).then(function (res) {
          ui.rsiEvolving = false;
          showToast((res && res.summary) || 'RSI 进化已触发');
          loadState();
        }).catch(function (err) {
          ui.rsiEvolving = false;
          showToast('进化失败：' + (err && err.message ? err.message : err));
          render();
        });
        return;
      }

      if (t.closest('#eaPatrolCasesBtn') && !ui.casePatrolling) {
        var rawPatrolInput = String(ui.caseImportInput || '').trim();
        var patrolKw = (rawPatrolInput && !/^https?:\/\//i.test(rawPatrolInput) && !/xhslink\.com|douyin\.com/i.test(rawPatrolInput)) ? rawPatrolInput : '';
        ui.casePatrolling = true;
        ui.caseAuthAlert = null;
        render();
        api('/viral-refs/patrol', { method: 'POST', body: { keyword: patrolKw, minLikes: 100, limit: 18, finalLimit: 3 } }).then(function (res) {
          ui.casePatrolling = false;
          if (res && res.ok === false && res.code === 'WAITING_AUTH') {
            ui.caseAuthAlert = { platform: 'xiaohongshu', message: res.reason || '请在 Ego Lite 扫码登录小红书后重试' };
            render();
            return;
          }
          showToast('巡检「' + ((res && res.keyword) || '千帆热词') + '」新增 ' + ((res && res.addedCount) || 0) + ' 条待选案例');
          loadState();
        }).catch(function (err) {
          ui.casePatrolling = false;
          showToast('巡检失败：' + (err && err.message ? err.message : err));
          render();
        });
        return;
      }

      if (t.closest('#eaSyncMetricsBtn')) {
        openTaskModal({
          command: 'fetch_metrics',
          heading: '同步小红书数据',
          badge: '创作者后台 + 千帆 · 自动认领已发',
          prompt: '连接小红书创作者服务平台与千帆后台，自动认领手机端已发实况笔记并回写曝光、点击、互动与出单数据',
          contextRefs: { contentType: 'note', platform: 'xhs' },
        });
        return;
      }

      if (t.closest('#eaCleanZeroBtn')) {
        openTaskModal({
          command: 'delist_product',
          heading: '清理零曝光图文',
          badge: '≥' + ui.data.quota.cleanDays + '天零曝光零出单',
          prompt: '清理连续 ' + ui.data.quota.cleanDays + ' 天零曝光且零出单的图文作品（已出单/有曝光硬锁保护）',
          contextRefs: { contentType: 'note' },
        });
        return;
      }

      var delistRaceBtn = t.closest('[data-delist-race]');
      if (delistRaceBtn) {
        var delTarget = (ui.data.raceMetrics || []).find(function (r) { return r.id === delistRaceBtn.dataset.delistRace; });
        if (delTarget) {
          var isDelVid = delTarget.contentType === 'video' || Boolean(delTarget.videoId);
          var isDelNote = !isDelVid && (delTarget.contentType === 'note' || Boolean(delTarget.noteId));
          openTaskModal({
            command: 'delist_product',
            heading: isDelVid ? '清理视频' : (isDelNote ? '清理图文' : '下架商品卡'),
            badge: delTarget.douyinVideoId || delTarget.douyinNoteId || delTarget.xhsNoteId || delTarget.douyinProductId || delTarget.title,
            prompt: isDelVid
              ? ('通过 Ego (Lite) 清理零播放带货视频「' + delTarget.title + '」')
              : (isDelNote
                ? ('通过 Ego (Lite) 清理零曝光带货图文「' + delTarget.title + '」')
                : ('通过 Ego (Lite) 下架已发布副卡「' + delTarget.title + '」' + (delTarget.douyinProductId ? '（ID: ' + delTarget.douyinProductId + '）' : ''))),
            contextRefs: { raceIds: [delTarget.id], manualSingle: true },
          });
        }
        return;
      }

      var relistRaceBtn = t.closest('[data-relist-race]');
      if (relistRaceBtn) {
        var relTarget = (ui.data.raceMetrics || []).find(function (r) { return r.id === relistRaceBtn.dataset.relistRace; });
        if (relTarget) {
          openTaskModal({
            command: 'publish_product',
            heading: '重新上架',
            badge: relTarget.douyinProductId || relTarget.title,
            prompt: '通过 Ego (Lite) 在抖店后台重新上架商品「' + relTarget.title + '」（ID: ' + relTarget.douyinProductId + '）',
            contextRefs: { mode: 'relist', raceIds: [relTarget.id] },
          });
        }
        return;
      }

      var repubBtn = t.closest('[data-republish-queue], [data-republish-race], [data-republish-profile], [data-republish-note], [data-republish-video]');
      if (repubBtn) {
        var rpNoteId = repubBtn.dataset.republishNote || '';
        var rpVideoId = repubBtn.dataset.republishVideo || '';
        var payload = {
          queueId: repubBtn.dataset.republishQueue || '',
          raceId: repubBtn.dataset.republishRace || '',
          profileId: repubBtn.dataset.republishProfile || '',
          noteId: rpNoteId,
          videoId: rpVideoId,
        };
        var preSave = (rpNoteId && ui.neDraft && ui.neDraft.id === rpNoteId)
          ? api('/notes', { method: 'POST', body: ui.neDraft })
          : ((rpVideoId && ui.veDraft && ui.veDraft.id === rpVideoId)
            ? api('/videos', { method: 'POST', body: ui.veDraft })
            : Promise.resolve());
        preSave.then(function () {
          return api('/queue/republish', { method: 'POST', body: payload });
        }).then(function (qItem) {
          var rpCt = getItemContentType(qItem);
          var rpLbl = rpCt === 'video' ? '带货视频' : (rpCt === 'note' ? '带货图文' : '商品卡');
          loadState().then(function () {
            var isNoteRepub = rpCt === 'note';
            openTaskModal({
              command: 'publish_product',
              heading: '发布' + (isNoteRepub ? '图文' : rpLbl),
              badge: qItem.title,
              prompt: isNoteRepub
                ? ('通过 Ego (Lite) 打开小红书千帆发布静态图文「' + qItem.title + '」')
                : ('通过 Ego (Lite) 发布' + rpLbl + '「' + qItem.title + '」至抖店'),
              contextRefs: { queueIds: [qItem.id], ...(isNoteRepub ? { publishPlatform: firstCapPlatform(['note.publish']) } : {}) },
            });
          });
        }).catch(function (err) { showToast(err.message); });
        return;
      }

      var delRaceBtn = t.closest('[data-del-race]');
      if (delRaceBtn) {
        var delRaceId = delRaceBtn.dataset.delRace;
        var raceIdx = (ui.data.raceMetrics || []).findIndex(function (r) { return r.id === delRaceId; });
        api('/race/' + encodeURIComponent(delRaceId), { method: 'DELETE' }).then(function (removed) {
          loadState();
          showToast('已删除赛马记录', function () {
            api('/race/restore', { method: 'POST', body: { item: removed, index: raceIdx } }).then(loadState);
          });
        }).catch(function (err) { showToast(err.message); });
        return;
      }

      var raceRepBtn = t.closest('[data-race-replicate]');
      if (raceRepBtn) {
        var raceItem = ui.data.raceMetrics.find(function (r) { return r.id === raceRepBtn.dataset.raceReplicate; });
        if (raceItem) {
          var isVidR = raceItem.contentType === 'video' || Boolean(raceItem.videoId);
          var isNoteR = !isVidR && (raceItem.contentType === 'note' || Boolean(raceItem.noteId));
          var openWithVariant = function (scId, varId, scHasImg) {
            if (isVidR) {
              openVideoGenModal(raceItem.baseProfileId, {
                heading: '复刻出单视频（A/B 新变体）',
                prompt: '基于出单场景生成全新 A/B 变体带货视频',
                contextRefs: { sceneId: scId, sceneImageId: scId, variantId: varId },
              });
            } else if (isNoteR) {
              openNoteGenModal(raceItem.baseProfileId, {
                heading: '复刻出单图文（A/B 新变体）',
                prompt: '基于出单场景生成全新 A/B 变体带货图文',
                contextRefs: { sceneId: scId, sceneImageId: scId, variantId: varId, imageEditMode: scHasImg ? 'copy_and_bg' : 'copy_only' },
              });
            } else {
              openTaskModal({
                command: 'generate_image',
                heading: '复刻出单商品卡（A/B 新变体）',
                badge: raceItem.sceneName ? ('出单场景 · ' + raceItem.sceneName) : raceItem.title,
                profileId: raceItem.baseProfileId,
                prompt: '基于出单场景的全新 A/B FABE 5图文案生成商品卡套图',
                contextRefs: {
                  profileId: raceItem.baseProfileId,
                  contentType: 'card',
                  imageScope: 'all',
                  imageEditMode: scHasImg ? 'copy_and_bg' : 'copy_only',
                  sceneId: scId,
                  sceneImageId: scId,
                  variantId: varId,
                },
              });
            }
          };
          // 若出单记录携带 sceneId，先 0 积分在该出单场景上派生全新 A/B 变体再直达生图弹窗
          if (raceItem.sceneId && raceItem.baseProfileId) {
            showToast('正在基于出单场景派生新 A/B 文案变体…');
            api('/profiles/' + encodeURIComponent(raceItem.baseProfileId) + '/scenes/' + encodeURIComponent(raceItem.sceneId) + '/variants', {
              method: 'POST',
              body: { prompt: '围绕已出单作品「' + raceItem.title + '」换一个更强转化的切入角度' },
            }).then(function (res) {
              return loadState().then(function () {
                var newVarId = (res && res.variant && res.variant.id) || '';
                var hasImg = Boolean(res && res.scene && res.scene.image);
                openWithVariant(raceItem.sceneId, newVarId, hasImg);
              });
            }).catch(function () {
              openWithVariant(raceItem.sceneId, raceItem.variantId || '', false);
            });
            return;
          }
          if (isVidR) {
            openVideoGenModal(raceItem.baseProfileId, {
              heading: '复刻出单视频',
              prompt: '复刻出单带货视频「' + raceItem.title + '」的真人手机实拍 UGC 运镜与卖点节奏，生成一条新的 9:16 带货视频',
            });
          } else if (isNoteR) {
            openNoteGenModal(raceItem.baseProfileId, {
              heading: '复刻出单图文',
              prompt: '复刻出单带货图文「' + raceItem.title + '」的真人 UGC 视角与强电商结构，生成新一组 3:4 带货图文',
            });
          } else {
            openTaskModal({
              command: 'generate_image',
              heading: '复刻优胜款',
              badge: raceItem.title,
              profileId: raceItem.baseProfileId,
              prompt: '复刻赛马优胜「' + raceItem.title + '」，生成 1 张新主图并组装副卡',
            });
          }
        }
        return;
      }

      var promoteBtn = t.closest('[data-promote-viral]');
      if (promoteBtn) {
        api('/race/' + encodeURIComponent(promoteBtn.dataset.promoteViral) + '/promote', { method: 'POST' }).then(function () {
          showToast('已设为爆款参考');
          loadState();
        }).catch(function (err) { showToast(err.message); });
        return;
      }

      if (t.closest('#eaImportViralBtn')) {
        var vInp = container.querySelector('#eaViralFileInput');
        if (vInp) vInp.click();
        return;
      }

      var isInnerCardAction = Boolean(
        t.closest('[data-chk-queue-btn]')
        || t.closest('[data-del-queue]')
        || t.closest('[data-cancel-queue]')
        || t.closest('[data-resume-queue]')
        || t.closest('[data-retry-queue]')
        || t.closest('[data-replicate-note]')
        || t.closest('[data-replicate-profile]')
        || t.closest('[data-open-note-qr]')
        || t.closest('[data-del-profile]')
        || t.closest('[data-preview-group]')
      );

      var openProf = t.closest('[data-open-profile]');
      if (openProf && !isInnerCardAction) {
        openProductDetail(openProf.dataset.openProfile, openProf.dataset.from, openProf.dataset.openDyId, openProf.dataset.openSet);
        return;
      }

      var openNoteBtn = t.closest('[data-open-note]');
      if (openNoteBtn && !isInnerCardAction) {
        openNoteDetail(openNoteBtn.dataset.openNote, openNoteBtn.dataset.from, openNoteBtn.dataset.openDyNote, openNoteBtn.dataset.noteMode);
        return;
      }

      var openVideoBtn = t.closest('[data-open-video]');
      if (openVideoBtn && !isInnerCardAction) {
        openVideoDetail(openVideoBtn.dataset.openVideo, openVideoBtn.dataset.from, openVideoBtn.dataset.openDyVid);
        return;
      }

      var genNoteBtn = t.closest('[data-gen-note-profile]');
      if (genNoteBtn) {
        openNoteGenModal(genNoteBtn.dataset.genNoteProfile);
        return;
      }

      var fissionBtn = t.closest('[data-fission-profile]');
      if (fissionBtn) {
        var fp = getProfile(fissionBtn.dataset.fissionProfile);
        openTaskModal({
          command: 'generate_image',
          heading: '生成商品卡',
          badge: fp ? (fp.shortTitle + ' (' + fp.code + ')') : '',
          profileId: fp ? fp.id : undefined,
          prompt: '围绕「' + (fp ? fp.shortTitle : '主卡') + '」核心卖点生成商品卡主图',
          contextRefs: { contentType: 'card' },
        });
        return;
      }

      var delProfileBtn = t.closest('[data-del-profile]');
      if (delProfileBtn) {
        var delProfId = delProfileBtn.dataset.delProfile;
        var profIdx = (ui.data.baseProfiles || []).findIndex(function (p) { return p.id === delProfId; });
        api('/profiles/' + encodeURIComponent(delProfId), { method: 'DELETE' }).then(function (removed) {
          loadState();
          showToast('已删除商品卡「' + (removed.shortTitle || removed.title || removed.code) + '」', function () {
            api('/profiles/restore', { method: 'POST', body: { item: removed, index: profIdx } }).then(loadState);
          });
        }).catch(function (err) { showToast(err.message); });
        return;
      }

      if (t.closest('#eaSyncShopProductsBtn')) {
        openTaskModal({
          command: 'fetch_metrics',
          heading: '同步店铺商品',
          badge: '仅同步「在售」缺失商品与主图 SKU',
          prompt: '连接 Ego (Lite) 扫描小红书千帆在售商品，增量导入知识库缺失商品的主图、SKU 与底价（逐条落库）',
          contextRefs: { mode: 'sync_products', syncPlatform: firstCapPlatform(['products.sync']), maxImportPerRun: 1 },
        });
        return;
      }

      var setTplBtn = t.closest('[data-set-template-profile]');
      if (setTplBtn) {
        e.stopPropagation();
        var tplPid = String(setTplBtn.dataset.setTemplateProfile || '').trim();
        var nextTplState = setTplBtn.dataset.isTemplate !== '1';
        api('/profiles/' + encodeURIComponent(tplPid) + '/template', {
          method: 'POST',
          body: { isTemplate: nextTplState },
        }).then(function () {
          showToast(nextTplState ? '已设为新增商品默认模版' : '已取消默认模版');
          loadState();
        }).catch(function (err) { showToast(err.message || '设置模版失败'); });
        return;
      }

      if (t.closest('#eaToggleTemplateBtn') && ui.peDraft) {
        var nextDetTpl = !ui.peDraft.isTemplate;
        api('/profiles/' + encodeURIComponent(ui.peDraft.id) + '/template', {
          method: 'POST',
          body: { isTemplate: nextDetTpl },
        }).then(function () {
          ui.peDraft.isTemplate = nextDetTpl;
          showToast(nextDetTpl ? '已设为新增商品默认模版' : '已取消默认模版');
          render();
          loadState();
        }).catch(function (err) { showToast(err.message || '设置模版失败'); });
        return;
      }

      if (t.closest('#eaAddStyleBtn') && ui.peDraft) {
        var stInp = container.querySelector('#eaAddStyleInput');
        var rawSt = stInp ? String(stInp.value || '').trim() : '';
        if (rawSt) {
          var addArr = rawSt.split(/[,，、/|;\n]+/).map(function (x) { return x.trim(); }).filter(Boolean);
          var curArr = Array.isArray(ui.peDraft.styles) ? ui.peDraft.styles.slice() : [];
          addArr.forEach(function (v) { if (curArr.indexOf(v) < 0 && curArr.length < 12) curArr.push(v); });
          ui.peDraft.styles = curArr;
          if (stInp) stInp.value = '';
          render();
        }
        return;
      }

      var delStyleBtn = t.closest('[data-del-style-idx]');
      if (delStyleBtn && ui.peDraft) {
        var delStIdx = Number(delStyleBtn.dataset.delStyleIdx);
        if (Array.isArray(ui.peDraft.styles) && delStIdx >= 0 && delStIdx < ui.peDraft.styles.length) {
          ui.peDraft.styles.splice(delStIdx, 1);
          render();
        }
        return;
      }

      if (t.closest('#eaAddProfileBtn')) {
        var allProfs = (ui.data && Array.isArray(ui.data.baseProfiles)) ? ui.data.baseProfiles : [];
        var n = allProfs.length + 1;
        var primaryPlat = (hasPlatform('xhs') && !hasPlatform('douyin'))
          ? 'xhs'
          : (hasPlatform('douyin') ? 'douyin' : (hasPlatform('xhs') ? 'xhs' : ''));
        var tpl = allProfs.find(function (p) { return p && p.isTemplate; }) || null;
        var payload;
        if (tpl) {
          var tplMains = Array.isArray(tpl.mainImages) && tpl.mainImages.length > 0 ? tpl.mainImages.slice() : ['001.jpg'];
          var tplSpecs = Array.isArray(tpl.specs) && tpl.specs.length > 0
            ? tpl.specs.map(function (sp) { return Object.assign({}, sp, { skuCode: '', previewImg: '' }); })
            : [{ color: '默认规格', model: 'iPhone 18 Pro Max', price: Math.max(19.9, Number(tpl.minPrice || 15)), stock: 500, previewImg: '' }];
          payload = {
            cardType: '主卡',
            platform: tpl.platform || primaryPlat,
            isTemplate: false,
            publishStatus: 'unpublished',
            code: String(379012776055131380 + n),
            title: String(tpl.title || '新商品').replace(/\s*副本\d*$/, '').slice(0, 54) + ' 副本',
            shortTitle: String(tpl.shortTitle || '新商品').replace(/\s*副本\d*$/, '').slice(0, 18) + n,
            category: tpl.category || '3C数码配件 / 手机壳/保护套',
            brand: tpl.brand || '通用',
            minPrice: Number(tpl.minPrice || 15.0),
            mainImages: tplMains,
            detailImages: [],
            sellingPoints: Array.isArray(tpl.sellingPoints) ? tpl.sellingPoints.slice() : [],
            attributes: Array.isArray(tpl.attributes) ? JSON.parse(JSON.stringify(tpl.attributes)) : [],
            styles: Array.isArray(tpl.styles) && tpl.styles.length > 0 ? tpl.styles.slice() : ['极简风', '小众', '气质'],
            specs: tplSpecs,
          };
        } else {
          payload = {
            cardType: '主卡',
            platform: primaryPlat,
            isTemplate: false,
            publishStatus: 'unpublished',
            code: String(379012776055131380 + n),
            title: '适用iPhone18ProMax新款高透透明手机壳 系列' + n,
            shortTitle: '18PM新款透明壳' + n,
            mainImages: ['001.jpg'],
            detailImages: [],
            minPrice: 15.0,
            styles: ['极简风', '小众', '气质'],
            specs: [{ color: '高透经典版', model: 'iPhone 18 Pro Max', price: 19.9, stock: 500, previewImg: '' }],
          };
        }
        api('/profiles', {
          method: 'POST',
          body: payload,
        }).then(function (created) {
          loadState().then(function () { openProductDetail(created.id, 'assets'); });
          showToast(tpl ? '已按模版新建商品，请修改后保存' : '已新建商品档案');
        }).catch(function (err) { showToast(err.message || '新建商品失败'); });
        return;
      }

      // Product Detail Page actions
      if (t.closest('#eaBackFromPdp')) {
        ui.page = 'tabs'; ui.tab = ui.returnTab || 'assets'; render(); return;
      }

      // Image-Set (套图) actions
      var startRenameSetBtn = t.closest('[data-start-rename-set]');
      if (startRenameSetBtn && ui.peDraft) {
        ui.peRenamingSetId = startRenameSetBtn.dataset.startRenameSet;
        render();
        setTimeout(function () {
          var inp = container.querySelector('#eaRenameSetInput');
          if (inp) { inp.focus(); inp.select(); }
        }, 15);
        return;
      }
      var delSetBtn = t.closest('[data-del-set]');
      if (delSetBtn && ui.peDraft) {
        deleteDraftImageSet(ui.peDraft, delSetBtn.dataset.delSet);
        return;
      }
      var switchSetBtn = t.closest('[data-switch-set]');
      if (switchSetBtn && ui.peDraft) {
        if (!t.closest('#eaRenameSetInput')) {
          switchDraftImageSet(ui.peDraft, switchSetBtn.dataset.switchSet);
        }
        return;
      }
      if (t.closest('[data-add-set]') && ui.peDraft) {
        addDraftImageSet(ui.peDraft);
        return;
      }
      if (t.closest('[data-toggle-set-panel]') && ui.peDraft) {
        ui.peSetPanelOpen = !ui.peSetPanelOpen;
        ui.peRenamingSetId = null;
        render();
        return;
      }
      var restoreFieldBtn = t.closest('[data-restore-set-field]');
      if (restoreFieldBtn && ui.peDraft) {
        var rField = restoreFieldBtn.dataset.restoreSetField;
        var resNow = resolveDraftSetMedia(ui.peDraft);
        var actS = resNow.activeSet;
        if (actS && rField === 'detail') {
          actS.detailImages = [];
          showToast('详情图已恢复自动同步当前套图主图');
          hydrateDraftFromSets(ui.peDraft);
          render();
          return;
        }
        if (!resNow.isBase && actS) {
          if (rField === 'main') {
            actS.mainImages = [];
            ui.peHeroIdx = 0;
            ui.pePreviewSource = 'main';
            showToast('主图已恢复沿用「' + resNow.baseSet.name + '」');
          } else if (rField === 'video') {
            actS.mainVideo = '';
            actS.mainVideoCover = '';
            actS.disableMainVideo = false;
            showToast('主图视频已恢复沿用「' + resNow.baseSet.name + '」');
          } else if (rField === 'spec') {
            actS.specImages = {};
            showToast('规格图已全部恢复沿用「' + resNow.baseSet.name + '」');
          }
          hydrateDraftFromSets(ui.peDraft);
          render();
        }
        return;
      }
      var trigUpload = t.closest('[data-trigger-upload]');
      if (trigUpload) {
        var kind = trigUpload.dataset.triggerUpload;
        if (kind === 'main') container.querySelector('#eaPeMainImgInput').click();
        else if (kind === 'video') container.querySelector('#eaPeMainVideoInput').click();
        else if (kind === 'detail') container.querySelector('#eaPeDetailImgInput').click();
        return;
      }
      var clearSpecBtn = t.closest('[data-set-clear-spec]');
      if (clearSpecBtn && ui.peDraft) {
        var cColor = clearSpecBtn.dataset.setClearSpec;
        var rSpec = resolveDraftSetMedia(ui.peDraft);
        if (rSpec.activeSet && rSpec.activeSet.specImages) {
          delete rSpec.activeSet.specImages[cColor];
        }
        hydrateDraftFromSets(ui.peDraft);
        var fellBack = !rSpec.isBase && Boolean(rSpec.baseSet && rSpec.baseSet.specImages && rSpec.baseSet.specImages[cColor]);
        showToast(fellBack
          ? ('「' + cColor + '」已恢复沿用「' + rSpec.baseSet.name + '」规格图')
          : ('已清除当前套图「' + cColor + '」规格图'));
        render();
        return;
      }
      var setUpSpec = t.closest('[data-set-upload-spec]');
      if (setUpSpec && ui.peDraft) {
        ui.uploadingSpecColor = setUpSpec.dataset.setUploadSpec;
        ui.uploadingSkuIdx = -1;
        container.querySelector('#eaPeSkuImgInput').click();
        return;
      }

      if (t.closest('#eaReplaceHeroImgBtn') && ui.peDraft) {
        var repHeroIdx = Math.min(ui.peHeroIdx, Math.max(0, (ui.peDraft.mainImages || []).length - 1));
        ui.replacingMedia = { kind: 'main', idx: repHeroIdx };
        container.querySelector('#eaPeReplaceMediaInput').click();
        return;
      }
      if (t.closest('#eaRegenSlotBtn') && ui.peDraft) {
        var rSlot = Math.min(ui.peHeroIdx, Math.max(0, (ui.peDraft.mainImages || []).length - 1));
        var activeSetObj = getActiveImageSet(ui.peDraft);
        openTaskModal({
          command: 'generate_image',
          heading: '重生成单张主图',
          badge: (activeSetObj ? activeSetObj.name + ' · ' : '') + '第 ' + (rSlot + 1) + ' 张 · ' + (ui.peDraft.shortTitle || ui.peDraft.title),
          profileId: ui.peDraft.id,
          prompt: '重生成第 ' + (rSlot + 1) + ' 张主图',
          contextRefs: {
            mode: 'regenerate_slot',
            profileId: ui.peDraft.id,
            imageSetId: ui.peDraft.activeImageSetId || '',
            slotIndex: rSlot,
          },
        });
        return;
      }
      if (t.closest('#eaHeroPrev') && ui.peDraft) {
        var len = (ui.peDraft.mainImages || []).length;
        if (len > 1) { ui.peHeroIdx = (ui.peHeroIdx - 1 + len) % len; ui.pePreviewSource = 'main'; render(); }
        return;
      }
      if (t.closest('#eaHeroNext') && ui.peDraft) {
        var len2 = (ui.peDraft.mainImages || []).length;
        if (len2 > 1) { ui.peHeroIdx = (ui.peHeroIdx + 1) % len2; ui.pePreviewSource = 'main'; render(); }
        return;
      }
      var delMain = t.closest('[data-del-main-img]');
      if (delMain && ui.peDraft) {
        var delMainIdx = Number(delMain.dataset.delMainImg);
        var rm = resolveDraftSetMedia(ui.peDraft);
        if (rm.inheritMain) {
          // Copy-on-Write: copy inherited main images to this set before removing one
          rm.activeSet.mainImages = rm.mainImages.slice();
        }
        if (rm.isBase && !ui.peSetPanelOpen && rm.activeSet.mainImages.length <= 1) {
          showToast('套图1至少保留 1 张主图（可在「维护套图」中清空重传）');
          return;
        }
        rm.activeSet.mainImages.splice(delMainIdx, 1);
        var nextRm = hydrateDraftFromSets(ui.peDraft);
        ui.peHeroIdx = Math.max(0, Math.min(ui.peHeroIdx, nextRm.mainImages.length - 1));
        if (!rm.isBase && rm.activeSet.mainImages.length === 0 && rm.baseSet.mainImages.length > 0) {
          showToast('已恢复沿用「' + rm.baseSet.name + '」主图');
        } else if (nextRm.mainImages.length === 0) {
          showToast('主图已清空，保存前请至少导入 1 张主图');
        }
        render();
        return;
      }
      var delMainVid = t.closest('[data-del-main-video]');
      if (delMainVid && ui.peDraft) {
        var rv = resolveDraftSetMedia(ui.peDraft);
        rv.activeSet.mainVideo = '';
        rv.activeSet.mainVideoCover = '';
        if (!rv.isBase && rv.baseSet && rv.baseSet.mainVideo) {
          rv.activeSet.disableMainVideo = true;
          showToast('本套图已设为不使用视频（可随时点击「恢复沿用」）');
        } else {
          rv.activeSet.disableMainVideo = false;
          showToast('已移除当前套图主图视频，点击「保存」生效');
        }
        hydrateDraftFromSets(ui.peDraft);
        if (ui.pePreviewSource === 'video') ui.pePreviewSource = 'main';
        render();
        return;
      }
      var selVid = t.closest('[data-pe-video]');
      if (selVid && ui.peDraft && ui.peDraft.mainVideo) {
        ui.pePreviewSource = 'video';
        render();
        return;
      }
      var selHero = t.closest('[data-pe-hero]');
      if (selHero) {
        var peIdx = Number(selHero.dataset.peHero);
        ui.peHeroIdx = peIdx;
        ui.pePreviewSource = 'main';
        render();
        return;
      }

      var pickSku = t.closest('[data-pick-sku]');
      if (pickSku) { ui.peSkuIdx = Number(pickSku.dataset.pickSku); ui.pePreviewSource = 'sku'; render(); return; }

      var delDet = t.closest('[data-del-det-img]');
      if (delDet && ui.peDraft) {
        var delDetIdx = Number(delDet.dataset.delDetImg);
        var rd = resolveDraftSetMedia(ui.peDraft);
        if (rd.inheritDetail) {
          rd.activeSet.detailImages = rd.detailImages.slice();
        }
        rd.activeSet.detailImages.splice(delDetIdx, 1);
        hydrateDraftFromSets(ui.peDraft);
        if (!rd.isBase && rd.activeSet.detailImages.length === 0 && rd.baseSet.detailImages.length > 0) {
          showToast('已恢复沿用「' + rd.baseSet.name + '」详情图');
        }
        render(); return;
      }
      var repMain = t.closest('[data-replace-main-img]');
      if (repMain && ui.peDraft) {
        ui.replacingMedia = { kind: 'main', idx: Number(repMain.dataset.replaceMainImg) };
        container.querySelector('#eaPeReplaceMediaInput').click();
        return;
      }
      var repDet = t.closest('[data-replace-det-img]');
      if (repDet && ui.peDraft) {
        ui.replacingMedia = { kind: 'detail', idx: Number(repDet.dataset.replaceDetImg) };
        container.querySelector('#eaPeReplaceMediaInput').click();
        return;
      }
      if (t.closest('#eaAddMainImgBtn')) { container.querySelector('#eaPeMainImgInput').click(); return; }
      if (t.closest('#eaAddMainVideoBtn')) { container.querySelector('#eaPeMainVideoInput').click(); return; }
      if (t.closest('#eaAddDetImgBtn')) { container.querySelector('#eaPeDetailImgInput').click(); return; }

      var upSku = t.closest('[data-upload-sku]');
      if (upSku) {
        ui.uploadingSkuIdx = Number(upSku.dataset.uploadSku);
        ui.uploadingSpecColor = '';
        container.querySelector('#eaPeSkuImgInput').click();
        return;
      }

      if (t.closest('[data-toggle-specs]') && ui.peDraft) {
        ui.peSpecsExpanded = !ui.peSpecsExpanded;
        render();
        return;
      }

      if (t.closest('#eaAddSpecBtn') && ui.peDraft) {
        ui.peDraft.specs.push({
          color: '新颜色分类' + (ui.peDraft.specs.length + 1),
          model: 'iPhone 18 Pro Max',
          price: Math.max(Number(ui.peDraft.minPrice || 15), 19.9),
          stock: 500,
          skuCode: 'SKU-' + String(ui.peDraft.specs.length + 1).padStart(2, '0'),
          previewImg: '',
        });
        ui.peSpecsExpanded = true;
        hydrateDraftFromSets(ui.peDraft);
        render(); return;
      }

      var delSpec = t.closest('[data-del-spec]');
      if (delSpec && ui.peDraft) {
        if (ui.peDraft.specs.length > 1) {
          ui.peDraft.specs.splice(Number(delSpec.dataset.delSpec), 1);
          ui.peSkuIdx = Math.min(ui.peSkuIdx, ui.peDraft.specs.length - 1);
          hydrateDraftFromSets(ui.peDraft);
          render();
        } else { showToast('至少保留 1 条规格'); }
        return;
      }

      var peTab = t.closest('[data-pe-tab]');
      if (peTab) { ui.peSubTab = peTab.dataset.peTab; render(); return; }

      var toggleLayeredTagBtn = t.closest('[data-toggle-layered-tag]');
      if (toggleLayeredTagBtn && ui.peDraft) {
        var presetVal = String(toggleLayeredTagBtn.dataset.toggleLayeredTag || '').trim();
        if (!presetVal) return;
        ui.peDraft.sellingPoints = Array.isArray(ui.peDraft.sellingPoints) ? ui.peDraft.sellingPoints : [];
        var hitIdx = ui.peDraft.sellingPoints.indexOf(presetVal);
        if (hitIdx >= 0) {
          ui.peDraft.sellingPoints.splice(hitIdx, 1);
        } else {
          if (ui.peDraft.sellingPoints.length >= 12) { showToast('最多添加 12 个标签'); return; }
          ui.peDraft.sellingPoints.push(presetVal);
        }
        render();
        return;
      }

      if (t.closest('#eaAddSellingBtn') && ui.peDraft) {
        var spInput = container.querySelector('#eaNewSellingInput');
        var rawVal = String(spInput ? spInput.value : '').trim();
        var itemsToAdd = rawVal.split(/[,，、\s]+/).map(function (s) { return s.replace(/^#+/, '').trim(); }).filter(Boolean);
        if (!itemsToAdd.length) { showToast('请输入标签内容'); return; }
        ui.peDraft.sellingPoints = Array.isArray(ui.peDraft.sellingPoints) ? ui.peDraft.sellingPoints : [];
        var addedCnt = 0;
        for (var ai = 0; ai < itemsToAdd.length; ai += 1) {
          var one = itemsToAdd[ai].slice(0, 24);
          if (ui.peDraft.sellingPoints.length >= 12) { showToast('最多添加 12 个标签'); break; }
          if (ui.peDraft.sellingPoints.indexOf(one) >= 0) continue;
          ui.peDraft.sellingPoints.push(one);
          addedCnt += 1;
        }
        if (addedCnt === 0 && ui.peDraft.sellingPoints.length < 12) { showToast('该标签已存在'); return; }
        render();
        var nextInp = container.querySelector('#eaNewSellingInput');
        if (nextInp) nextInp.focus();
        return;
      }

      var delSellingBtn = t.closest('[data-del-selling]');
      if (delSellingBtn && ui.peDraft) {
        var spIdx = Number(delSellingBtn.dataset.delSelling);
        if (Array.isArray(ui.peDraft.sellingPoints)) {
          ui.peDraft.sellingPoints.splice(spIdx, 1);
          render();
        }
        return;
      }

      if (t.closest('#eaPlanScenesCopyBtn') && ui.peDraft && !ui.peScenePlanning) {
        ui.peScenePlanning = true;
        render();
        // 先静默同步当前页未保存的卖点标签，确保策划严格基于最新卖点
        var syncFirst = api('/profiles', { method: 'POST', body: ui.peDraft }).catch(function () {});
        syncFirst.then(function () {
          return api('/profiles/' + encodeURIComponent(ui.peDraft.id) + '/plan-scenes-copy', {
            method: 'POST',
            body: { count: 3 },
          });
        }).then(function (planned) {
          ui.peScenePlanning = false;
          if (planned && ui.peDraft) {
            if (planned.audienceProfile) ui.peDraft.audienceProfile = JSON.parse(JSON.stringify(planned.audienceProfile));
            if (Array.isArray(planned.sceneImages)) ui.peDraft.sceneImages = JSON.parse(JSON.stringify(planned.sceneImages));
          }
          loadState();
          render();
          var matchedCnt = Number(planned && planned.matchedRealSceneCount || 0);
          showToast(matchedCnt > 0
            ? ('✓ 已 0 积分策划人群与文案，并自动匹配 ' + matchedCnt + ' 张全店实拍场景图（免文生场景图积分）')
            : '✓ 已 0 积分策划唯一人群、3 个使用场景及 FABE 5图/图文/视频文案');
        }).catch(function (err) {
          ui.peScenePlanning = false;
          showToast(err.message);
          render();
        });
        return;
      }

      if (t.closest('#eaFillSceneImgsBtn') && ui.peDraft) {
        openTaskModal({
          command: 'generate_image',
          heading: '补齐使用场景图',
          badge: ui.peDraft.shortTitle || ui.peDraft.title,
          profileId: ui.peDraft.id,
          prompt: '',
          contextRefs: {
            mode: 'generate_scenes',
            profileId: ui.peDraft.id,
            fillMissing: true,
          },
        });
        return;
      }

      var pickScVar = t.closest('[data-pick-scene-var]');
      if (pickScVar && ui.peDraft) {
        var pvParts = String(pickScVar.dataset.pickSceneVar || '').split('::');
        var targetScV = (ui.peDraft.sceneImages || []).find(function (s) { return s.id === pvParts[0]; });
        if (targetScV && pvParts[1]) {
          targetScV.activeVariantId = pvParts[1];
          render();
        }
        return;
      }

      var pickScCarrier = t.closest('[data-scene-carrier]');
      if (pickScCarrier) {
        var pcParts = String(pickScCarrier.dataset.sceneCarrier || '').split('::');
        if (pcParts[0] && pcParts[1]) {
          ui.peSceneCarrierMap[pcParts[0]] = pcParts[1];
          render();
        }
        return;
      }

      var addScVarBtn = t.closest('[data-add-scene-var]');
      if (addScVarBtn && ui.peDraft && !ui.peAddingVariantSceneId) {
        var addScId = addScVarBtn.dataset.addSceneVar;
        ui.peAddingVariantSceneId = addScId;
        render();
        api('/profiles/' + encodeURIComponent(ui.peDraft.id) + '/scenes/' + encodeURIComponent(addScId) + '/variants', {
          method: 'POST',
          body: {},
        }).then(function (res) {
          ui.peAddingVariantSceneId = '';
          if (res && res.scene && ui.peDraft && Array.isArray(ui.peDraft.sceneImages)) {
            var idxUpd = ui.peDraft.sceneImages.findIndex(function (s) { return s.id === res.scene.id; });
            if (idxUpd >= 0) ui.peDraft.sceneImages[idxUpd] = JSON.parse(JSON.stringify(res.scene));
          }
          loadState();
          render();
          showToast('✓ 已生成全新 A/B 变体「' + ((res && res.variant && res.variant.name) || '新变体') + '」');
        }).catch(function (err) {
          ui.peAddingVariantSceneId = '';
          showToast(err.message);
          render();
        });
        return;
      }

      var launchScGen = t.closest('[data-launch-scene-gen]');
      if (launchScGen && ui.peDraft) {
        var lType = launchScGen.dataset.launchSceneGen;
        var lScId = launchScGen.dataset.scId || '';
        var lVarId = launchScGen.dataset.varId || '';
        var lScObj = (ui.peDraft.sceneImages || []).find(function (s) { return s.id === lScId; });
        var lHasImg = Boolean(lScObj && lScObj.image);
        // 静默保存当前页可能修改过的 FABE 行文，确保生图读取最新编辑内容
        api('/profiles', { method: 'POST', body: ui.peDraft }).then(function () { return loadState(); }).catch(function () {}).then(function () {
          if (lType === 'note') {
            openNoteGenModal(ui.peDraft.id, {
              heading: '生成带货图文',
              prompt: '按场景「' + (lScObj ? lScObj.scene : '') + '」锁定文案与背景生成 3:4 带货图文',
              contextRefs: {
                sceneId: lScId,
                sceneImageId: lScId,
                variantId: lVarId,
                imageEditMode: 'copy_only',
              },
            });
          } else if (lType === 'video') {
            openVideoGenModal(ui.peDraft.id, {
              heading: '生成带货视频',
              prompt: '',
              contextRefs: {
                sceneId: lScId,
                sceneImageId: lScId,
                variantId: lVarId,
                imageEditMode: 'copy_only',
              },
            });
          } else {
            openTaskModal({
              command: 'generate_image',
              heading: '生成商品卡（FABE 5图）',
              badge: (lScObj ? (lScObj.topic || lScObj.scene).slice(0, 18) : (ui.peDraft.shortTitle || ui.peDraft.title)),
              profileId: ui.peDraft.id,
              prompt: '',
              contextRefs: {
                profileId: ui.peDraft.id,
                contentType: 'card',
                imageScope: 'all',
                imageEditMode: 'copy_only',
                sceneId: lScId,
                sceneImageId: lScId,
                variantId: lVarId,
              },
            });
          }
        });
        return;
      }

      if (t.closest('#eaGenScenesBtn') && ui.peDraft) {
        openTaskModal({
          command: 'generate_image',
          heading: '生成使用场景图',
          badge: ui.peDraft.shortTitle || ui.peDraft.title,
          profileId: ui.peDraft.id,
          prompt: '',
          contextRefs: {
            mode: 'generate_scenes',
            profileId: ui.peDraft.id,
            sceneCount: 3,
          },
        });
        return;
      }

      if (t.closest('#eaUploadSceneImgBtn') && ui.peDraft) {
        ui.replacingSceneIdx = null;
        var scInp = container.querySelector('#eaPeSceneImgInput');
        if (scInp) scInp.click();
        return;
      }

      var repSceneEl = t.closest('[data-replace-scene-img]');
      if (repSceneEl && ui.peDraft) {
        ui.replacingSceneIdx = Number(repSceneEl.dataset.replaceSceneImg);
        var scRepInp = container.querySelector('#eaPeSceneImgInput');
        if (scRepInp) scRepInp.click();
        return;
      }

      if (t.closest('#eaAddAudienceTagBtn') && ui.peDraft) {
        var audInp = container.querySelector('#eaAddAudienceTagInput');
        var rawAud = String(audInp ? audInp.value : '').trim();
        if (!rawAud) { showToast('请输入人群标签'); return; }
        var curAud = ui.peDraft.audienceProfile || {};
        var curTags = Array.isArray(curAud.audienceTags) && curAud.audienceTags.length
          ? curAud.audienceTags.slice()
          : (Array.isArray(curAud.interestTopics) ? curAud.interestTopics.slice() : []);
        rawAud.split(/[,，、/|;\n]+/).forEach(function (part) {
          var cleanPart = String(part || '').replace(/^#+/, '').trim().slice(0, 22);
          if (cleanPart && curTags.indexOf(cleanPart) < 0 && curTags.length < 14) curTags.push(cleanPart);
        });
        api('/profiles/' + encodeURIComponent(ui.peDraft.id) + '/audience-tags', {
          method: 'PATCH',
          body: { audienceTags: curTags },
        }).then(function (res) {
          ui.peDraft.audienceProfile = res.audienceProfile;
          var pStore = getProfile(ui.peDraft.id);
          if (pStore) pStore.audienceProfile = res.audienceProfile;
          render();
          var nextAudInp = container.querySelector('#eaAddAudienceTagInput');
          if (nextAudInp) nextAudInp.focus();
        }).catch(function (err) { showToast('保存人群标签失败：' + err.message, 'err'); });
        return;
      }

      var delAudTagBtn = t.closest('[data-del-audience-tag]');
      if (delAudTagBtn && ui.peDraft) {
        var delTi = Number(delAudTagBtn.dataset.delAudienceTag);
        var curAud2 = ui.peDraft.audienceProfile || {};
        var curTags2 = Array.isArray(curAud2.audienceTags) && curAud2.audienceTags.length
          ? curAud2.audienceTags.slice()
          : (Array.isArray(curAud2.interestTopics) ? curAud2.interestTopics.slice() : []);
        curTags2.splice(delTi, 1);
        api('/profiles/' + encodeURIComponent(ui.peDraft.id) + '/audience-tags', {
          method: 'PATCH',
          body: { audienceTags: curTags2 },
        }).then(function (res) {
          ui.peDraft.audienceProfile = res.audienceProfile;
          var pStore2 = getProfile(ui.peDraft.id);
          if (pStore2) pStore2.audienceProfile = res.audienceProfile;
          render();
        }).catch(function (err) { showToast('移除人群标签失败：' + err.message, 'err'); });
        return;
      }

      var regenSceneBtn = t.closest('[data-regen-scene]');
      if (regenSceneBtn && ui.peDraft) {
        var rsIdx = Number(regenSceneBtn.dataset.regenScene);
        var targetSc = (ui.peDraft.sceneImages || [])[rsIdx];
        if (targetSc) {
          openTaskModal({
            command: 'generate_image',
            heading: '重生成使用场景图',
            badge: targetSc.scene,
            profileId: ui.peDraft.id,
            prompt: targetSc.visualSetting || targetSc.scene,
            contextRefs: {
              mode: 'generate_scenes',
              profileId: ui.peDraft.id,
              sceneCount: 1,
              singleScene: targetSc.scene,
              sceneId: targetSc.id,
            },
          });
        }
        return;
      }

      var delSceneBtn = t.closest('[data-del-scene]');
      if (delSceneBtn && ui.peDraft) {
        var dsIdx = Number(delSceneBtn.dataset.delScene);
        if (Array.isArray(ui.peDraft.sceneImages)) {
          ui.peDraft.sceneImages.splice(dsIdx, 1);
          render();
        }
        return;
      }

      // Light Task 1: 自动填写属性 (in-place loading, NO modal)
      if (t.closest('#eaAutoFillAttrsBtn') && ui.peDraft && !ui.peAutoFilling) {
        ui.peAutoFilling = true;
        render();
        api('/profiles/' + encodeURIComponent(ui.peDraft.id) + '/auto-fill', { method: 'POST' }).then(function (updated) {
          ui.peDraft.attributes = updated.attributes;
          if (updated && updated.brand) ui.peDraft.brand = updated.brand;
          ui.peAutoFilling = false;
          ui.peHighlightAttrs = true;
          render();
          showToast('✓ 已在当前页自动填写 5 项属性');
          setTimeout(function () { ui.peHighlightAttrs = false; render(); }, 1300);
        }).catch(function (err) {
          ui.peAutoFilling = false;
          showToast(err.message);
          render();
        });
        return;
      }

      if (t.closest('#eaListProductBtn') && ui.peDraft) {
        hydrateDraftFromSets(ui.peDraft);
        if (!Array.isArray(ui.peDraft.mainImages) || ui.peDraft.mainImages.length === 0) {
          showToast('至少需要 1 张商品主图才能上架');
          return;
        }
        var listPid = ui.peDraft.id;
        var listTitle = ui.peDraft.shortTitle || ui.peDraft.title || ui.peDraft.code || '商品';
        api('/profiles', { method: 'POST', body: ui.peDraft })
          .then(function () {
            return api('/queue/republish', { method: 'POST', body: { profileId: listPid } });
          })
          .then(function (qItem) {
            return loadState().then(function () {
              openTaskModal({
                command: 'publish_product',
                heading: '商品上架',
                badge: listTitle,
                prompt: '通过 Ego (Lite) 将商品「' + listTitle + '」上架到小红书千帆店铺（ark.xiaohongshu.com/app-item/good/create）',
                contextRefs: { queueIds: [qItem.id], publishPlatform: firstCapPlatform(['card.publish']), isProductListing: true },
              });
            });
          })
          .catch(function (err) { showToast('准备上架失败：' + (err && err.message ? err.message : err)); });
        return;
      }

      if (t.closest('#eaSavePdpBtn') && ui.peDraft) {
        hydrateDraftFromSets(ui.peDraft);
        if (!Array.isArray(ui.peDraft.mainImages) || ui.peDraft.mainImages.length === 0) {
          showToast('至少需要 1 张主图，请先在套图1或当前套图导入主图');
          return;
        }
        api('/profiles', { method: 'POST', body: ui.peDraft }).then(function () {
          ui.page = 'tabs';
          ui.tab = ui.returnTab || 'assets';
          showToast('已保存商品详情与套图并同步缩略图');
          loadState();
        }).catch(function (err) { showToast('保存拦截：' + err.message); });
        return;
      }

      // Graphic-Note Detail Page actions
      if (t.closest('#eaBackFromNote')) {
        ui.neCoverPicker = null;
        ui.page = 'tabs'; ui.tab = ui.returnTab || 'launch'; render(); return;
      }
      if (t.closest('#eaNotePrev') && ui.neDraft) {
        var nLen = (ui.neDraft.images || []).length;
        if (nLen > 1) { ui.neHeroIdx = (ui.neHeroIdx - 1 + nLen) % nLen; ui.neCoverPicker = null; render(); }
        return;
      }
      if (t.closest('#eaNoteNext') && ui.neDraft) {
        var nLen2 = (ui.neDraft.images || []).length;
        if (nLen2 > 1) { ui.neHeroIdx = (ui.neHeroIdx + 1) % nLen2; ui.neCoverPicker = null; render(); }
        return;
      }
      var delNoteImg = t.closest('[data-del-note-img]');
      if (delNoteImg && ui.neDraft) {
        if ((ui.neDraft.images || []).length > 1) {
          ui.neDraft.images.splice(Number(delNoteImg.dataset.delNoteImg), 1);
          ui.neHeroIdx = Math.max(0, Math.min(ui.neHeroIdx, ui.neDraft.images.length - 1));
          ui.neCoverPicker = null;
          render();
        } else { showToast('图文至少保留 1 张图片'); }
        return;
      }
      var selNoteHero = t.closest('[data-ne-hero]');
      if (selNoteHero) {
        var neIdx = Number(selNoteHero.dataset.neHero);
        ui.neHeroIdx = neIdx;
        ui.neCoverPicker = null;
        render();
        return;
      }
      if (t.closest('#eaAddNoteImgBtn') || t.closest('#eaAddNoteImgBtnHero')) {
        container.querySelector('#eaNeAddImgInput').click(); return;
      }
      if (t.closest('#eaReplaceNoteHeroBtn') && ui.neDraft) {
        ui.replacingMedia = { kind: 'note', idx: Math.min(ui.neHeroIdx, Math.max(0, (ui.neDraft.images || []).length - 1)) };
        container.querySelector('#eaNeReplaceImgInput').click();
        return;
      }
      if (t.closest('#eaCloseLiveCoverPicker')) {
        ui.neCoverPicker = null;
        render();
        return;
      }
      var pickLiveCovBtn = t.closest('[data-pick-live-cover]');
      if ((pickLiveCovBtn || t.closest('#eaAutoPickLiveCoverBtn')) && ui.neDraft && ui.neCoverPicker) {
        if (ui.neCoverPicker.applying) return;
        var pkSlot = ui.neCoverPicker.slotIndex;
        var pkTime = null;
        if (pickLiveCovBtn) {
          pkTime = Number(pickLiveCovBtn.dataset.pickLiveCover);
        } else {
          var bestFr = (ui.neCoverPicker.frames || [])[ui.neCoverPicker.bestIndex] || null;
          pkTime = bestFr ? Number(bestFr.timeSec) : null;
        }
        ui.neCoverPicker.applying = true;
        render();
        api('/notes/' + encodeURIComponent(ui.neDraft.id) + '/slot-cover', {
          method: 'POST',
          body: { slotIndex: pkSlot, timeSec: pkTime },
        }).then(function (res) {
          var d = (res && res.data) || res;
          if (d && d.note && ui.neDraft && ui.neDraft.id === d.noteId) {
            ui.neDraft.images = Array.isArray(d.note.images) ? d.note.images.slice() : ui.neDraft.images;
            ui.neDraft.liveMedia = Array.isArray(d.note.liveMedia) ? d.note.liveMedia.slice() : ui.neDraft.liveMedia;
            if (ui.data && Array.isArray(ui.data.graphicNotes)) {
              ui.data.graphicNotes = ui.data.graphicNotes.map(function (x) {
                return x && x.id === d.noteId ? d.note : x;
              });
            }
          }
          ui.neCoverPicker = null;
          showToast('已重截封面并同步实况包（' + (d && d.coverTimeSec != null ? Number(d.coverTimeSec).toFixed(2) + 's' : '高光帧') + '）');
          render();
          loadState();
        }).catch(function (err) {
          if (ui.neCoverPicker) ui.neCoverPicker.applying = false;
          showToast('换封面失败：' + (err && err.message || err));
          render();
        });
        return;
      }
      if (t.closest('#eaRegenNoteSlotBtn') && ui.neDraft) {
        var nrSlot = Math.min(ui.neHeroIdx, Math.max(0, (ui.neDraft.images || []).length - 1));
        var nrLiveArr = Array.isArray(ui.neDraft.liveMedia) ? ui.neDraft.liveMedia : [];
        var nrCurLive = nrLiveArr[nrSlot];
        if (nrCurLive && nrCurLive.video && ui.neLiveMode === 'image') {
          if (ui.neCoverPicker && ui.neCoverPicker.noteId === ui.neDraft.id && ui.neCoverPicker.slotIndex === nrSlot && !ui.neCoverPicker.loading) {
            ui.neCoverPicker = null;
            render();
            return;
          }
          ui.neCoverPicker = {
            noteId: ui.neDraft.id,
            slotIndex: nrSlot,
            loading: true,
            applying: false,
            frames: [],
            bestIndex: 0,
            durationSec: 3,
          };
          render();
          api('/notes/' + encodeURIComponent(ui.neDraft.id) + '/slot-cover-frames', {
            method: 'POST',
            body: { slotIndex: nrSlot, count: 8 },
          }).then(function (res) {
            var d = (res && res.data) || res;
            if (!ui.neCoverPicker || ui.neCoverPicker.noteId !== ui.neDraft.id || ui.neCoverPicker.slotIndex !== nrSlot) return;
            ui.neCoverPicker.loading = false;
            ui.neCoverPicker.frames = (d && Array.isArray(d.frames)) ? d.frames : [];
            ui.neCoverPicker.bestIndex = (d && Number.isFinite(Number(d.bestIndex))) ? Number(d.bestIndex) : 0;
            ui.neCoverPicker.durationSec = (d && Number(d.durationSec)) || 3;
            render();
          }).catch(function (err) {
            ui.neCoverPicker = null;
            showToast('抽帧失败：' + (err && err.message || err));
            render();
          });
          return;
        }
        var nrPrevCfg = (ui.neDraft.lastGenConfig && typeof ui.neDraft.lastGenConfig === 'object') ? ui.neDraft.lastGenConfig : {};
        var nrInheritedSceneId = String(nrPrevCfg.sceneImageId || ui.neDraft.sceneLibraryId || '').trim();
        openTaskModal({
          command: 'generate_image',
          heading: '重生成',
          profileId: ui.neDraft.baseProfileId,
          contextRefs: {
            mode: 'regenerate_note_slot',
            contentType: 'note',
            noteId: ui.neDraft.id,
            sourceNoteId: ui.neDraft.id,
            profileId: ui.neDraft.baseProfileId,
            slotIndex: nrSlot,
            aspectRatio: '3:4',
            ...(nrInheritedSceneId ? { sceneImageId: nrInheritedSceneId } : {}),
          },
        });
        return;
      }
      var neTypeBtn = t.closest('[data-ne-notetype]');
      if (neTypeBtn && ui.neDraft) {
        ui.neDraft.noteType = neTypeBtn.dataset.neNotetype === 'organic' ? 'organic' : 'cart';
        render(); return;
      }
      var neParaBtn = t.closest('[data-ne-paradigm]');
      if (neParaBtn && ui.neDraft) {
        ui.neDraft.paradigm = neParaBtn.dataset.neParadigm;
        render(); return;
      }
      if (t.closest('#eaSaveNoteBtn') && ui.neDraft) {
        api('/notes', { method: 'POST', body: ui.neDraft }).then(function () {
          ui.page = 'tabs';
          ui.tab = ui.returnTab || 'launch';
          showToast('已保存带货图文并同步队列质检状态');
          loadState();
        }).catch(function (err) { showToast('保存拦截：' + err.message); });
        return;
      }

      // Short-Video Detail Page actions
      if (t.closest('#eaBackFromVideo')) {
        ui.page = 'tabs'; ui.tab = ui.returnTab || 'launch'; render(); return;
      }
      var selVePreview = t.closest('[data-ve-preview]');
      if (selVePreview && ui.veDraft) {
        ui.vePreviewSource = selVePreview.dataset.vePreview === 'cover' ? 'cover' : 'video';
        render();
        return;
      }
      if ((t.closest('#eaReplaceVideoBtn') || t.closest('#eaAddVideoBtnHero')) && ui.veDraft) {
        container.querySelector('#eaVeReplaceVideoInput').click(); return;
      }
      if (t.closest('#eaReplaceVideoCoverBtn') && ui.veDraft) {
        container.querySelector('#eaVeReplaceCoverInput').click(); return;
      }
      if (t.closest('#eaRegenVideoCoverBtn') && ui.veDraft) {
        openTaskModal({
          command: 'generate_image',
          heading: '生成视频封面',
          badge: '9:16 封面 · ' + ui.veDraft.title,
          profileId: ui.veDraft.baseProfileId,
          prompt: '按「' + (ui.veDraft.paradigm || '开箱上手') + '」主题自动优选垫图生成 9:16 竖屏视频封面，保留原视频不变',
          contextRefs: {
            mode: 'regenerate_video_cover',
            contentType: 'video',
            videoId: ui.veDraft.id,
            profileId: ui.veDraft.baseProfileId,
            paradigm: ui.veDraft.paradigm || '开箱上手',
            aspectRatio: '9:16',
          },
        });
        return;
      }
      if (t.closest('#eaRegenVideoBtn') && ui.veDraft) {
        openTaskModal({
          command: 'generate_image',
          heading: '重生成带货视频',
          badge: '9:16 · ' + (ui.veDraft.durationSec || 5) + 's · ' + ui.veDraft.title,
          profileId: ui.veDraft.baseProfileId,
          prompt: ui.veDraft.videoPrompt || ('重新生成「' + ui.veDraft.title + '」的 9:16 真人手机手持实拍带货视频，锁定商品外观不变'),
          contextRefs: {
            mode: 'regenerate_video',
            contentType: 'video',
            videoId: ui.veDraft.id,
            profileId: ui.veDraft.baseProfileId,
            paradigm: ui.veDraft.paradigm || '开箱上手',
            imageEditMode: 'copy_only',
            durationSec: Number(ui.veDraft.durationSec || 5),
            aspectRatio: '9:16',
          },
        });
        return;
      }
      var veParaBtn = t.closest('[data-ve-paradigm]');
      if (veParaBtn && ui.veDraft) {
        ui.veDraft.paradigm = veParaBtn.dataset.veParadigm;
        render(); return;
      }
      if (t.closest('#eaSaveVideoBtn') && ui.veDraft) {
        api('/videos', { method: 'POST', body: ui.veDraft }).then(function () {
          ui.page = 'tabs';
          ui.tab = ui.returnTab || 'launch';
          showToast('已保存带货视频并同步队列质检状态');
          loadState();
        }).catch(function (err) { showToast('保存拦截：' + err.message); });
        return;
      }

      // Viral Detail Page actions


      if (t.closest('#eaBackFromViral')) {
        ui.page = 'tabs'; ui.tab = 'assets'; ui.assetsSubTab = 'cases'; render(); return;
      }
      if (t.closest('#eaClearViralImg')) { ui.viralCleared = true; render(); return; }
      if (t.closest('#eaViralImportSlot')) { container.querySelector('#eaReplaceViralImg').click(); return; }

      // Light Task 2: 重新拆解 (in-place loading, NO modal) —先保存最新粘贴的爆款原文再拆解结构骨架
      if (t.closest('#eaDeconstructBtn') && ui.activeViralId && !ui.viralDeconstructing) {
        var srcTxtVal = (container.querySelector('#eaViralSourceTextInput') || {}).value;
        ui.viralDeconstructing = true;
        render();
        var preSave = typeof srcTxtVal === 'string'
          ? api('/viral-refs/' + encodeURIComponent(ui.activeViralId), { method: 'PATCH', body: { sourceText: srcTxtVal } })
          : Promise.resolve();
        preSave.then(function () {
          return api('/viral-refs/' + encodeURIComponent(ui.activeViralId) + '/deconstruct', { method: 'POST' });
        }).then(function () {
          ui.viralDeconstructing = false;
          ui.viralHighlightPrompt = true;
          loadState();
          showToast('✓ 已提取爆款结构骨架并更新拆解提示词');
          setTimeout(function () { ui.viralHighlightPrompt = false; render(); }, 1300);
        }).catch(function (err) {
          ui.viralDeconstructing = false;
          showToast(err.message);
          render();
        });
        return;
      }

      if (t.closest('#eaSaveViralPromptBtn') && ui.activeViralId) {
        var pVal = (container.querySelector('#eaViralPromptInput') || {}).value || '';
        var sVal = (container.querySelector('#eaViralSourceTextInput') || {}).value || '';
        api('/viral-refs/' + encodeURIComponent(ui.activeViralId), {
          method: 'PATCH',
          body: { deconstructedPrompt: pVal, sourceText: sVal },
        }).then(function () {
          showToast('已保存爆款原文与拆解提示词');
          loadState();
        }).catch(function (err) { showToast(err.message); });
        return;
      }

      if (t.closest('#eaReplicateViralBtn') && ui.activeViralId) {
        var vr = getViral(ui.activeViralId);
        if (vr) {
          var vrType = vr.contentType === 'video' ? 'video' : (vr.contentType === 'card' ? 'card' : 'note');
          openTaskModal({
            command: 'generate_image',
            heading: vrType === 'note' ? '复刻爆款图文' : (vrType === 'video' ? '复刻爆款视频' : '复刻爆款商品卡'),
            badge: vr.title,
            prompt: vr.deconstructedPrompt || ('复刻爆款「' + vr.title + '」结构骨架，替换为本品核心卖点并避开零曝光词'),
            contextRefs: {
              contentType: vrType,
              viralRefId: vr.id,
              contentAngle: (vr.blueprint && vr.blueprint.angleType) || '',
            },
          });
        }
        return;
      }

      if (t.closest('#eaDeleteViralBtn') && ui.activeViralId) {
        api('/viral-refs/' + encodeURIComponent(ui.activeViralId), { method: 'DELETE' }).then(function () {
          ui.page = 'tabs'; ui.tab = 'assets'; ui.assetsSubTab = 'cases';
          showToast('已删除案例');
          loadState();
        }).catch(function (err) { showToast(err.message); });
        return;
      }

      // Pre-flight & Standalone Task Modal actions (always closeable immediately; running tasks stay in global background queue)
      if (t.closest('#eaCloseTaskModal') || t.id === 'eaTaskBackdrop') {
        var hadRunningTask = Boolean(ui.taskModal && ui.taskModal.task && (ui.taskModal.task.status === 'pending' || ui.taskModal.task.status === 'running' || ui.taskModal.task.status === 'waiting_auth'));
        stopTaskPolling(); ui.taskModal = null;
        if (hadRunningTask) {
          showToast('任务已转入后台队列运行，可点右下角「队列」随时查看');
          loadState();
        }
        render(); return;
      }
      if (t.closest('#eaToggleSkillRule') && ui.taskModal) {
        ui.taskModal.showRule = !ui.taskModal.showRule; render(); return;
      }
      if (t.closest('#eaToggleTaskLogs') && ui.taskModal) {
        var curLogsExp = Boolean(ui.taskModal.showLogs || (!ui.taskModal.logsToggled && ui.taskModal.task && (ui.taskModal.task.status === 'failed' || ui.taskModal.task.status === 'needs_fallback')));
        ui.taskModal.logsToggled = true;
        ui.taskModal.showLogs = !curLogsExp;
        render();
        var logEl = container.querySelector('#eaTaskLogBox');
        if (logEl) logEl.scrollTop = logEl.scrollHeight;
        return;
      }
      var modalGenTypeBtn = t.closest('[data-modal-gen-type]');
      if (modalGenTypeBtn && ui.taskModal && !ui.taskModal.task) {
        var rawCt = modalGenTypeBtn.dataset.modalGenType;
        var pickedCt = rawCt === 'video' ? 'video' : (rawCt === 'note' ? 'note' : 'card');
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        ui.taskModal.contextRefs.contentType = pickedCt;
        if (ui.taskModal.contextRefs.isReplicateModal) {
          ui.taskModal.contextRefs.aspectRatio = pickedCt === 'card' ? '1:1' : (pickedCt === 'video' ? '9:16' : '3:4');
          ui.taskModal.contextRefs.replicateOutputMode = pickedCt === 'video' ? 'live' : 'image';
          if (pickedCt === 'card' && ui.taskModal.contextRefs.liveReplicateEditMode === 'product_only') {
            ui.taskModal.contextRefs.liveReplicateEditMode = 'bg_only';
          }
          if (pickedCt === 'video' && !ui.taskModal.contextRefs.durationSec) {
            ui.taskModal.contextRefs.durationSec = 4;
          }
          render();
          return;
        }
        ui.taskModal.contextRefs.customTitle = undefined;
        var hasScenePicked = Boolean(ui.taskModal.contextRefs.sceneImageId);
        var pChipNow = (ui.taskModal.chips || []).find(function (c) { return c.type === 'profile' && c.id; });
        var pObjNow = pChipNow ? getProfile(pChipNow.id) : null;
        var pNameNow = pObjNow ? (pObjNow.shortTitle || pObjNow.title) : '商品';
        if (pickedCt === 'video') {
          ui.taskModal.heading = '生成视频';
          ui.taskModal.contextRefs.paradigm = ['开箱上手', '细节特写实测', '桌面随身展示'].indexOf(ui.taskModal.contextRefs.paradigm) >= 0
            ? ui.taskModal.contextRefs.paradigm : '开箱上手';
          ui.taskModal.contextRefs.videoMode = hasScenePicked ? 'ai_seedance' : 'reuse_main_video';
          ui.taskModal.contextRefs.imageEditMode = hasScenePicked ? 'bg_only' : 'copy_only';
          ui.taskModal.contextRefs.durationSec = Number(ui.taskModal.contextRefs.durationSec || 5);
          ui.taskModal.contextRefs.aspectRatio = '9:16';
          ui.taskModal.prompt = '围绕「' + pNameNow + '」生成 9:16 竖屏带货视频';
        } else if (pickedCt === 'note') {
          ui.taskModal.heading = '生成图文';
          ui.taskModal.contextRefs.paradigm = ['痛点讨论', '开箱实测', '桌面场景'].indexOf(ui.taskModal.contextRefs.paradigm) >= 0
            ? ui.taskModal.contextRefs.paradigm : '开箱实测';
          ui.taskModal.contextRefs.imageMode = hasScenePicked ? 'cover_only' : 'reuse_set';
          ui.taskModal.contextRefs.imageEditMode = hasScenePicked ? 'bg_only' : 'copy_only';
          ui.taskModal.contextRefs.aspectRatio = '3:4';
          ui.taskModal.prompt = '围绕「' + pNameNow + '」创作 3:4 种草图文';
        } else {
          ui.taskModal.heading = '生成商品卡';
          ui.taskModal.contextRefs.imageEditMode = hasScenePicked ? 'bg_only' : 'copy_only';
          ui.taskModal.contextRefs.aspectRatio = '1:1';
          ui.taskModal.prompt = '围绕「' + pNameNow + '」核心卖点生成商品卡主图';
        }
        syncModalCopySelection(ui.taskModal);
        var swScId = (ui.taskModal.wizSelectedTopic && ui.taskModal.wizSelectedTopic.sceneId) || (ui.taskModal.contextRefs && ui.taskModal.contextRefs.sceneId) || '';
        var swScObj = (pObjNow && swScId && Array.isArray(pObjNow.sceneImages))
          ? pObjNow.sceneImages.find(function (s) { return s && s.id === swScId; })
          : null;
        if (swScObj) {
          hydrateWizCopyFromScene(ui.taskModal, swScObj, pickedCt);
        } else {
          ui.taskModal.wizCopy = { title: '', coverLinesText: '', body: '', script: '', hashtagsText: '', visualSuggestion: (ui.taskModal.wizSelectedTopic && ui.taskModal.wizSelectedTopic.visualSuggestion) || '' };
        }
        render();
        runWizardAutoMatch(ui.taskModal, { forceScene: !ui.taskModal.sceneUserPicked });
        if (ui.taskModal.wizSelectedTopic && ui.taskModal.wizSelectedTopic.topic && !String((ui.taskModal.wizCopy && ui.taskModal.wizCopy.title) || '').trim()) {
          runWizardAiCopy(ui.taskModal);
        }
        return;
      }
      var modalNoteTypeBtn = t.closest('[data-modal-note-type]');
      if (modalNoteTypeBtn && ui.taskModal && !ui.taskModal.task) {
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        ui.taskModal.contextRefs.noteType = modalNoteTypeBtn.dataset.modalNoteType === 'organic' ? 'organic' : 'cart';
        render();
        refreshModalPromptPreview();
        return;
      }
      var modalVidDurBtn = t.closest('[data-modal-vid-dur]');
      if (modalVidDurBtn && ui.taskModal && !ui.taskModal.task) {
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        ui.taskModal.contextRefs.durationSec = Number(modalVidDurBtn.dataset.modalVidDur || 5);
        render();
        return;
      }
      if (t.closest('#eaModalUploadSceneBtn') && ui.taskModal && !ui.taskModal.task) {
        var modScInp = container.querySelector('#eaModalSceneUploadInput');
        if (modScInp) modScInp.click();
        return;
      }
      if (t.closest('#eaModalUploadHandBtn') && ui.taskModal && !ui.taskModal.task) {
        var modHdInp = container.querySelector('#eaModalHandUploadInput');
        if (modHdInp) modHdInp.click();
        return;
      }
      var delBgBtn = t.closest('[data-del-bg-ref]');
      if (delBgBtn && ui.taskModal && !ui.taskModal.task) {
        e.stopPropagation();
        var delBgId = String(delBgBtn.dataset.delBgRef || '').trim();
        var isLibBg = delBgBtn.dataset.delBgLib === '1';
        if (isLibBg && delBgId) {
          api('/scene-library/' + encodeURIComponent(delBgId), { method: 'DELETE' }).then(function () {
            if (ui.taskModal && ui.taskModal.contextRefs && ui.taskModal.contextRefs.sceneImageId === delBgId) {
              ui.taskModal.contextRefs.sceneImageId = '';
            }
            showToast('已删除背景参考图');
            loadState();
          }).catch(function (err) { showToast('删除失败：' + err.message); });
        } else if (delBgId && ui.taskModal && ui.taskModal.contextRefs && ui.taskModal.contextRefs.profileId) {
          var bgProf = getProfile(ui.taskModal.contextRefs.profileId);
          if (bgProf && Array.isArray(bgProf.sceneImages)) {
            var nextProfScenes = bgProf.sceneImages.filter(function (s) { return s && s.id !== delBgId; });
            api('/profiles', {
              method: 'POST',
              body: Object.assign({}, bgProf, { sceneImages: nextProfScenes }),
            }).then(function () {
              if (ui.taskModal && ui.taskModal.contextRefs && ui.taskModal.contextRefs.sceneImageId === delBgId) {
                ui.taskModal.contextRefs.sceneImageId = '';
              }
              showToast('已删除背景参考图');
              loadState();
            }).catch(function (err) { showToast('删除失败：' + err.message); });
          }
        }
        return;
      }
      var delHandBtn = t.closest('[data-del-hand-ref]');
      if (delHandBtn && ui.taskModal && !ui.taskModal.task) {
        e.stopPropagation();
        var delHdId = delHandBtn.dataset.delHandRef;
        api('/scene-library/' + encodeURIComponent(delHdId), { method: 'DELETE' }).then(function () {
          if (ui.taskModal && ui.taskModal.contextRefs && ui.taskModal.contextRefs.handImageId === delHdId) {
            ui.taskModal.contextRefs.handImageId = '';
          }
          showToast('已删除手模参考图');
          loadState();
        }).catch(function (err) { showToast('删除失败：' + err.message); });
        return;
      }
      var pickHandBtn = t.closest('[data-modal-pick-hand]');
      if (pickHandBtn && ui.taskModal && !ui.taskModal.task) {
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        ui.taskModal.contextRefs.handImageId = pickHandBtn.dataset.modalPickHand || '';
        render();
        return;
      }
      var modalPickSceneBtn = t.closest('[data-modal-pick-scene]');
      if (modalPickSceneBtn && ui.taskModal && !ui.taskModal.task) {
        var pickVal = modalPickSceneBtn.dataset.modalPickScene;
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        ui.taskModal.sceneUserPicked = true;
        var curModCt = ui.taskModal.contextRefs.contentType === 'video' ? 'video' : (ui.taskModal.contextRefs.contentType === 'note' ? 'note' : 'card');
        if (pickVal === '__orig__') {
          ui.taskModal.contextRefs.sceneImageId = '';
          ui.taskModal.contextRefs.imageEditMode = 'copy_only';
          if (curModCt === 'note') ui.taskModal.contextRefs.imageMode = 'reuse_set';
          if (curModCt === 'video') ui.taskModal.contextRefs.videoMode = 'reuse_main_video';
        } else {
          ui.taskModal.contextRefs.sceneImageId = pickVal;
          ui.taskModal.contextRefs.imageEditMode = 'bg_only';
          if (curModCt === 'note' && ui.taskModal.contextRefs.imageMode === 'reuse_set') {
            ui.taskModal.contextRefs.imageMode = 'cover_only';
          }
          if (curModCt === 'video' && ui.taskModal.contextRefs.videoMode === 'reuse_main_video') {
            ui.taskModal.contextRefs.videoMode = 'ai_seedance';
          }
        }
        render();
        refreshModalPromptPreview();
        return;
      }
      if (t.closest('#eaModalNextTopicBtn') && ui.taskModal && !ui.taskModal.task && !ui.peScenePlanning) {
        var ntRefs = ui.taskModal.contextRefs || {};
        var ntChip = (ui.taskModal.chips || []).find(function (c) { return c.type === 'profile' && c.id; });
        var ntPid = ntRefs.profileId || (ntChip && ntChip.id) || (ui.data && ui.data.baseProfiles[0] && ui.data.baseProfiles[0].id) || '';
        var ntCt = ntRefs.contentType === 'video' ? 'video' : (ntRefs.contentType === 'note' ? 'note' : 'card');
        var ntOpts = getMatchingCopyOptions(ui.data, ntPid, ntCt);
        var curNtVal = (ntRefs.sceneId && ntRefs.variantId) ? ('scene::' + ntRefs.sceneId + '::' + ntRefs.variantId) : '';
        var curNtIdx = ntOpts.findIndex(function (o) { return o.value === curNtVal; });
        // Cycle through existing planned options first; when exhausted or empty, 0-Token re-plan fresh topics
        if (ntOpts.length > 1 && curNtIdx >= 0 && curNtIdx < ntOpts.length - 1) {
          var nextOpt = ntOpts[curNtIdx + 1];
          ntRefs.sceneId = nextOpt.sceneId;
          ntRefs.variantId = nextOpt.variantId;
          ntRefs.customTitle = undefined;
          ui.taskModal.contextRefs = ntRefs;
          render();
          refreshModalPromptPreview();
        } else if (ntPid) {
          ui.peScenePlanning = true;
          render();
          api('/profiles/' + encodeURIComponent(ntPid) + '/plan-scenes-copy', {
            method: 'POST',
            body: { count: 3 },
          }).then(function (res) {
            ui.peScenePlanning = false;
            return loadState().then(function () {
              if (ui.taskModal && !ui.taskModal.task && res && Array.isArray(res.sceneImages) && res.sceneImages[0]) {
                var firstSc = res.sceneImages[0];
                var firstVar = Array.isArray(firstSc.variants) && firstSc.variants[0];
                ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
                if (firstVar) {
                  ui.taskModal.contextRefs.sceneId = firstSc.id;
                  ui.taskModal.contextRefs.variantId = firstVar.id;
                  ui.taskModal.contextRefs.customTitle = undefined;
                }
                // Preserve explicitly picked sceneImageId; only fill when user hasn't picked one
                if (!ui.taskModal.sceneUserPicked && !ui.taskModal.contextRefs.sceneImageId && (firstSc.sceneLibraryId || firstSc.image)) {
                  ui.taskModal.contextRefs.sceneImageId = firstSc.sceneLibraryId || firstSc.id;
                }
              }
              showToast('✓ 已切换新选题（已自动避开近 7 天重复标题）');
              render();
              refreshModalPromptPreview();
            });
          }).catch(function (err) {
            ui.peScenePlanning = false;
            showToast(err.message);
            render();
          });
        }
        return;
      }
      var copyTextBtn = t.closest('[data-copy-text]');
      if (copyTextBtn) {
        var txtToCopy = copyTextBtn.dataset.copyText || '';
        if (txtToCopy && typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(txtToCopy).then(function () { showToast('✓ 已复制'); }).catch(function () { showToast('复制失败，请手动选中复制'); });
        } else if (txtToCopy) {
          showToast('已就绪：' + txtToCopy.slice(0, 30));
        }
        return;
      }
      var wizFunnelBtn = t.closest('[data-wiz-funnel]');
      if (wizFunnelBtn && ui.taskModal && !ui.taskModal.task) {
        ui.taskModal.wizFunnelFocus = wizFunnelBtn.dataset.wizFunnel || '';
        render();
        return;
      }
      if (t.closest('#eaWizFallbackAgentBtn') && ui.taskModal && ui.taskModal.wizFallback) {
        launchWizardAgentFallback(ui.taskModal.wizFallback);
        return;
      }
      var wizJumpBtn = t.closest('[data-wiz-jump-step]');
      if (wizJumpBtn && ui.taskModal && !ui.taskModal.task) {
        var jStep = Number(wizJumpBtn.dataset.wizJumpStep || 1);
        if (jStep >= 1 && jStep <= 3) {
          ui.taskModal.wizStep = jStep;
          ui.taskModal.wizFallback = null;
          render();
          if (jStep === 3) refreshModalPromptPreview();
        }
        return;
      }
      if (t.closest('#eaWizGenTopicsBtn') && ui.taskModal && !ui.taskModal.task) {
        runWizardAiTopics(ui.taskModal);
        return;
      }
      var wizPickTp = t.closest('[data-wiz-pick-topic]');
      if (wizPickTp && ui.taskModal && !ui.taskModal.task) {
        var pickTpId = wizPickTp.dataset.wizTopicId || '';
        var pickTpTitle = wizPickTp.dataset.wizTopicTitle || '';
        var mRef = ui.taskModal;
        var pChipW = (mRef.chips || []).find(function (c) { return c.type === 'profile' && c.id; });
        var pObjW = getProfile((mRef.contextRefs && mRef.contextRefs.profileId) || (pChipW && pChipW.id));
        var fromNew = (mRef.wizTopics || []).find(function (x) { return (pickTpId && x.sceneId === pickTpId) || x.topic === pickTpTitle; });
        var fromSaved = (pObjW && Array.isArray(pObjW.sceneImages))
          ? pObjW.sceneImages.find(function (s) { return (pickTpId && s.id === pickTpId) || s.topic === pickTpTitle; })
          : null;
        mRef.wizSelectedTopic = fromNew || (fromSaved ? {
          sceneId: fromSaved.id,
          topic: fromSaved.topic || fromSaved.scene || pickTpTitle,
          funnelTier: fromSaved.funnelTier || '',
          angleTag: fromSaved.angleTag || '',
          painTrigger: fromSaved.painTrigger || '',
          conversionHook: fromSaved.conversionHook || '',
          sellingPoint: fromSaved.sellingPoint || '',
          hookReason: fromSaved.kocAngle || fromSaved.painPoint || '',
          visualSuggestion: fromSaved.visualSuggestion || '',
        } : { sceneId: pickTpId, topic: pickTpTitle });
        mRef.wizCustomTopic = '';
        mRef.contextRefs = mRef.contextRefs || {};
        mRef.contextRefs.sceneId = mRef.wizSelectedTopic.sceneId || '';
        mRef.contextRefs.variantId = '';
        var curCtW = (mRef.contextRefs.contentType === 'video') ? 'video' : (mRef.contextRefs.contentType === 'card' ? 'card' : 'note');
        if (fromSaved) {
          hydrateWizCopyFromScene(mRef, fromSaved, curCtW);
        } else {
          mRef.wizCopy = { title: '', coverLinesText: '', body: '', script: '', hashtagsText: '', visualSuggestion: mRef.wizSelectedTopic.visualSuggestion || '' };
        }
        render();
        return;
      }
      if (t.closest('#eaWizNextToCopyBtn') && ui.taskModal && !ui.taskModal.task) {
        var m2 = ui.taskModal;
        var finalTp = String((m2.wizSelectedTopic && m2.wizSelectedTopic.topic) || m2.wizCustomTopic || '').trim();
        if (!finalTp) { showToast('请先选定或手写一个选题'); return; }
        if (!m2.wizSelectedTopic || (m2.wizCustomTopic && m2.wizCustomTopic.trim())) {
          m2.wizSelectedTopic = { sceneId: '', topic: finalTp, angleTag: '', sellingPoint: '', hookReason: '', visualSuggestion: '' };
          m2.wizCopy = { title: '', coverLinesText: '', body: '', script: '', hashtagsText: '', visualSuggestion: '' };
        }
        m2.wizStep = 2;
        m2.wizFallback = null;
        render();
        // Auto-call DSH default LLM to write copy when this topic has no copy yet for current carrier (no template!)
        if (!String((m2.wizCopy && m2.wizCopy.title) || '').trim()) {
          runWizardAiCopy(m2);
        }
        return;
      }
      if (t.closest('#eaWizGenCopyBtn') && ui.taskModal && !ui.taskModal.task) {
        runWizardAiCopy(ui.taskModal);
        return;
      }
      if (t.closest('#eaWizPrevStepBtn') && ui.taskModal && !ui.taskModal.task) {
        ui.taskModal.wizStep = Math.max(1, Number(ui.taskModal.wizStep || 1) - 1);
        ui.taskModal.wizFallback = null;
        render();
        return;
      }
      if (t.closest('#eaWizNextToMediaBtn') && ui.taskModal && !ui.taskModal.task) {
        var m3 = ui.taskModal;
        syncWizardToRefs(m3);
        // Persist edited topic & copy back to 产品库→选题 so both views stay 100% in sync
        var pChip3 = (m3.chips || []).find(function (c) { return c.type === 'profile' && c.id; });
        var pid3 = (m3.contextRefs && m3.contextRefs.profileId) || (pChip3 && pChip3.id) || '';
        var ct3 = (m3.contextRefs && m3.contextRefs.contentType) || 'note';
        if (pid3 && m3.wizSelectedTopic && m3.wizSelectedTopic.topic) {
          var cp3 = m3.wizCopy || {};
          api('/profiles/' + encodeURIComponent(pid3) + '/topics/save', {
            method: 'POST',
            body: {
              sceneId: m3.wizSelectedTopic.sceneId || (m3.contextRefs && m3.contextRefs.sceneId) || '',
              variantId: (m3.contextRefs && m3.contextRefs.variantId) || '',
              topic: m3.wizSelectedTopic.topic,
              funnelTier: m3.wizSelectedTopic.funnelTier || '',
              angleTag: m3.wizSelectedTopic.angleTag || '',
              painTrigger: m3.wizSelectedTopic.painTrigger || '',
              conversionHook: m3.wizSelectedTopic.conversionHook || '',
              sellingPoint: m3.wizSelectedTopic.sellingPoint || '',
              kocAngle: m3.wizSelectedTopic.hookReason || '',
              visualSuggestion: cp3.visualSuggestion || m3.wizSelectedTopic.visualSuggestion || '',
              carrier: ct3,
              title: cp3.title || '',
              coverLines: String(cp3.coverLinesText || '').split('\n').map(function (s) { return s.trim(); }).filter(Boolean).slice(0, 2),
              body: cp3.body || '',
              script: cp3.script || '',
              hashtags: String(cp3.hashtagsText || '').split(/[\s,，、#]+/).map(function (s) { return s.trim(); }).filter(Boolean).slice(0, 12),
              slidePlan: Array.isArray(cp3.slidePlan) ? cp3.slidePlan : [],
              scenePreference: cp3.scenePreference || null,
            },
          }).then(function (saved) {
            if (ui.taskModal === m3 && saved && saved.sceneId) {
              m3.contextRefs.sceneId = saved.sceneId;
              m3.wizSelectedTopic.sceneId = saved.sceneId;
              if (saved.variantId) m3.contextRefs.variantId = saved.variantId;
            }
            loadState();
          }).catch(function () {});
        }
        m3.wizStep = 3;
        m3.wizFallback = null;
        render();
        runWizardAutoMatch(m3, { forceScene: !m3.sceneUserPicked });
        return;
      }
      var wizDrawerBtn = t.closest('[data-wiz-drawer]');
      if (wizDrawerBtn && ui.taskModal && !ui.taskModal.task) {
        var nextDr = String(wizDrawerBtn.dataset.wizDrawer || '');
        ui.taskModal.wizMediaDrawer = (ui.taskModal.wizMediaDrawer === nextDr) ? '' : nextDr;
        render();
        return;
      }
      if ((t.closest('#eaWizPvPrev') || t.closest('#eaWizPvNext')) && ui.taskModal && !ui.taskModal.task) {
        var pvLen = (ui.taskModal.contextRefs && ui.taskModal.contextRefs.isReplicateModal && Array.isArray(ui.taskModal.wizReplicateSlides))
          ? ui.taskModal.wizReplicateSlides.length
          : (Array.isArray(ui.taskModal.wizSelectedBaseImages) ? ui.taskModal.wizSelectedBaseImages.length : 0);
        if (pvLen > 1) {
          var stepDir = t.closest('#eaWizPvPrev') ? -1 : 1;
          var curIdx = Number(ui.taskModal.wizPreviewIdx || 0);
          ui.taskModal.wizPreviewIdx = (curIdx + stepDir + pvLen) % pvLen;
          render();
        }
        return;
      }
      var repProfBtn = t.closest('[data-replicate-profile]');
      if (repProfBtn) {
        e.stopPropagation();
        var repPid = String(repProfBtn.dataset.replicateProfile || '').trim();
        if (repPid) {
          openTaskModal({
            command: 'generate_image',
            heading: '复刻',
            profileId: repPid,
            contextRefs: { contentType: 'note', sourceProfileId: repPid, noteType: 'organic', allowCarrierSwitch: false },
          });
        }
        return;
      }
      var repNoteBtn = t.closest('[data-replicate-note]');
      if (repNoteBtn) {
        var repNid = String(repNoteBtn.dataset.replicateNote || '').trim();
        var repNoteObj = (ui.data && Array.isArray(ui.data.graphicNotes))
          ? ui.data.graphicNotes.find(function (gn) { return gn && gn.id === repNid; })
          : null;
        if (repNoteObj) {
          openTaskModal({
            command: 'generate_image',
            heading: '复刻',
            profileId: (repNoteObj.baseProfileId && getProfile(repNoteObj.baseProfileId))
              ? repNoteObj.baseProfileId
              : ((ui.data && ui.data.baseProfiles[0] && ui.data.baseProfiles[0].id) || ''),
            contextRefs: { contentType: 'note', sourceNoteId: repNoteObj.id, noteType: repNoteObj.noteType || 'organic' },
          });
        }
        return;
      }
      var mediaAiTagBtn = t.closest('[data-media-ai-tag]');
      if (mediaAiTagBtn && ui.mediaDetailModal && !ui.mediaAiTaggingId) {
        var aiTagMediaId = String(mediaAiTagBtn.dataset.mediaAiTag || ui.mediaDetailModal.id || '').trim();
        if (aiTagMediaId) {
          ui.mediaAiTaggingId = aiTagMediaId;
          render();
          api('/media-assets/' + encodeURIComponent(aiTagMediaId) + '/ai-tag', {
            method: 'POST',
            body: {},
          }).then(function (res) {
            ui.mediaAiTaggingId = '';
            var nextTags = (res && Array.isArray(res.tags)) ? res.tags : [];
            var mList = (ui.data && Array.isArray(ui.data.mediaAssets)) ? ui.data.mediaAssets : [];
            var mObj = mList.find(function (x) { return x && x.id === aiTagMediaId; });
            if (mObj && nextTags.length > 0) mObj.tags = nextTags;
            showToast('已生成 ' + nextTags.length + ' 个素材标签' + (res && res.usedVision ? '（视觉识别）' : ''));
            render();
          }).catch(function (err) {
            ui.mediaAiTaggingId = '';
            showToast('AI 打标签失败：' + (err && err.message ? err.message : String(err)), true);
            render();
          });
        }
        return;
      }
      var aiPolishBtn = t.closest('[data-ai-polish-field]');
      if (aiPolishBtn) {
        runAiPolishCopy(aiPolishBtn.dataset.aiPolishScope || 'wizard', aiPolishBtn.dataset.aiPolishField || 'all');
        return;
      }
      var repOutBtn = t.closest('[data-rep-out-mode]');
      if (repOutBtn && ui.taskModal && !ui.taskModal.task) {
        var rawOut = String(repOutBtn.dataset.repOutMode || 'live');
        var nextOut = rawOut === 'copy' ? 'copy' : (rawOut === 'image' ? 'image' : 'live');
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        ui.taskModal.contextRefs.replicateOutputMode = nextOut;
        if (nextOut === 'copy') {
          ensureLlmMeta();
        } else {
          ui.taskModal.contextRefs.enableLivePhoto = nextOut === 'live';
          ui.taskModal.contextRefs.livePhotoMode = nextOut === 'live' ? 'ai' : 'free';
        }
        render(); return;
      }
      var repPvBtn = t.closest('[data-rep-pv-mode]');
      if (repPvBtn && ui.taskModal && !ui.taskModal.task) {
        ui.taskModal.wizRepPreviewMode = repPvBtn.dataset.repPvMode === 'image' ? 'image' : 'live';
        render(); return;
      }
      var repChkBtn = t.closest('[data-rep-toggle-check]');
      if (repChkBtn && ui.taskModal && !ui.taskModal.task) {
        e.stopPropagation();
        var chkIdx = Number(repChkBtn.dataset.repToggleCheck);
        if (Array.isArray(ui.taskModal.wizReplicateSlides) && ui.taskModal.wizReplicateSlides[chkIdx]) {
          if (ui.taskModal.contextRefs && ui.taskModal.contextRefs.mode === 'regenerate_note_slot') {
            ui.taskModal.wizReplicateSlides.forEach(function (sl, i) { if (sl) sl.selected = (i === chkIdx); });
            ui.taskModal.wizPreviewIdx = chkIdx;
            ui.taskModal.contextRefs.slotIndex = chkIdx;
          } else {
            ui.taskModal.wizReplicateSlides[chkIdx].selected = !ui.taskModal.wizReplicateSlides[chkIdx].selected;
          }
          render();
        }
        return;
      }
      var repSelThumb = t.closest('[data-rep-select-idx]');
      if (repSelThumb && ui.taskModal && !ui.taskModal.task) {
        var nextThumbIdx = Number(repSelThumb.dataset.repSelectIdx || 0);
        ui.taskModal.wizPreviewIdx = nextThumbIdx;
        if (ui.taskModal.contextRefs && ui.taskModal.contextRefs.mode === 'regenerate_note_slot') {
          ui.taskModal.contextRefs.slotIndex = nextThumbIdx;
          if (Array.isArray(ui.taskModal.wizReplicateSlides)) {
            ui.taskModal.wizReplicateSlides.forEach(function (sl, i) { if (sl) sl.selected = (i === nextThumbIdx); });
          }
        }
        render(); return;
      }
      var repPickProdBtn = t.closest('[data-rep-pick-prod]');
      if (repPickProdBtn && ui.taskModal && !ui.taskModal.task) {
        var pickedProdFn = String(repPickProdBtn.dataset.repPickProd || '').trim();
        if (pickedProdFn) {
          var curBase = Array.isArray(ui.taskModal.wizSelectedBaseImages) ? ui.taskModal.wizSelectedBaseImages.slice() : [];
          var existIdx = curBase.indexOf(pickedProdFn);
          if (existIdx >= 0) {
            if (curBase.length > 1) {
              curBase.splice(existIdx, 1);
            } else {
              showToast('至少保留 1 张商品参考图');
            }
          } else {
            if (curBase.length >= 6) {
              showToast('最多选择 6 张不同角度商品参考图');
            } else {
              curBase.push(pickedProdFn);
            }
          }
          ui.taskModal.wizSelectedBaseImages = curBase;
          ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
          ui.taskModal.contextRefs.selectedBaseImages = curBase.slice();
          render();
        }
        return;
      }
      if ((t.closest('#eaRepImportBtn') || t.closest('#eaRepImportBtnHero')) && ui.taskModal && !ui.taskModal.task) {
        var impEl = container.querySelector('#eaRepImportInput');
        if (impEl) impEl.click();
        return;
      }
      if (t.closest('#eaRepReplaceBtn') && ui.taskModal && !ui.taskModal.task) {
        var repEl = container.querySelector('#eaRepReplaceInput');
        if (repEl) repEl.click();
        return;
      }
      if (t.closest('#eaRepDeleteBtn') && ui.taskModal && !ui.taskModal.task) {
        var curSlides = Array.isArray(ui.taskModal.wizReplicateSlides) ? ui.taskModal.wizReplicateSlides : [];
        var delIdx = Math.min(Math.max(0, Number(ui.taskModal.wizPreviewIdx || 0)), Math.max(0, curSlides.length - 1));
        if (curSlides.length > 0) {
          curSlides.splice(delIdx, 1);
          ui.taskModal.wizPreviewIdx = Math.min(delIdx, Math.max(0, curSlides.length - 1));
          render();
        }
        return;
      }
      var wizPvDot = t.closest('[data-wiz-preview-idx]');
      if (wizPvDot && ui.taskModal && !ui.taskModal.task) {
        ui.taskModal.wizPreviewIdx = Number(wizPvDot.dataset.wizPreviewIdx || 0);
        render();
        return;
      }

      if (t.closest('#eaWizAutoMatchBtn') && ui.taskModal && !ui.taskModal.task) {
        ui.taskModal.sceneUserPicked = false;
        runWizardAutoMatch(ui.taskModal, { forceScene: true, forceRematch: true });
        showToast('✓ 已按选题意图重配底图与场景');
        return;
      }
      var wizPickSetBtn = t.closest('[data-wiz-pick-set]');
      if (wizPickSetBtn && ui.taskModal && !ui.taskModal.task) {
        var nextSetId = String(wizPickSetBtn.dataset.wizPickSet || '').trim();
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        ui.taskModal.contextRefs.sourceImageSetId = nextSetId;
        var psChip = (ui.taskModal.chips || []).find(function (c) { return c.type === 'profile' && c.id; });
        var psProf = getProfile(ui.taskModal.contextRefs.profileId || (psChip && psChip.id));
        if (psProf) {
          var setsArr = Array.isArray(psProf.imageSets) ? psProf.imageSets : [];
          var hitSet = nextSetId ? (setsArr.find(function (s) { return s && s.id === nextSetId; }) || setsArr[0]) : setsArr[0];
          var fbMains = (setsArr[0] && Array.isArray(setsArr[0].mainImages) && setsArr[0].mainImages.length)
            ? setsArr[0].mainImages
            : (Array.isArray(psProf.mainImages) ? psProf.mainImages : []);
          var nextMains = (hitSet && Array.isArray(hitSet.mainImages) && hitSet.mainImages.length) ? hitSet.mainImages : fbMains;
          var ctNow = ui.taskModal.contextRefs.contentType === 'video' ? 'video' : (ui.taskModal.contextRefs.contentType === 'card' ? 'card' : 'note');
          var nextSelected = nextMains.slice(0, ctNow === 'note' ? Math.min(4, nextMains.length) : nextMains.length);
          ui.taskModal.wizSelectedBaseImages = nextSelected;
          ui.taskModal.contextRefs.selectedBaseImages = nextSelected.slice();
        }
        render();
        runWizardAutoMatch(ui.taskModal, { forceScene: false });
        return;
      }
      var wizBaseBtn = t.closest('[data-wiz-toggle-base]');
      if (wizBaseBtn && ui.taskModal && !ui.taskModal.task) {
        var bFile = wizBaseBtn.dataset.wizToggleBase;
        var bList = Array.isArray(ui.taskModal.wizSelectedBaseImages) ? ui.taskModal.wizSelectedBaseImages.slice() : [];
        var bIdx = bList.indexOf(bFile);
        if (bIdx >= 0) {
          if (bList.length > 1) bList.splice(bIdx, 1);
          else showToast('至少保留 1 张商品底图');
        } else {
          bList.push(bFile);
        }
        ui.taskModal.wizSelectedBaseImages = bList;
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        ui.taskModal.contextRefs.selectedBaseImages = bList.slice();
        render();
        refreshModalPromptPreview();
        return;
      }
      var wizRenderEngBtn = t.closest('[data-wiz-render-engine]');
      if (wizRenderEngBtn && ui.taskModal && !ui.taskModal.task) {
        var nextEng = wizRenderEngBtn.dataset.wizRenderEngine === 'jimeng' ? 'jimeng' : 'local';
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        ui.taskModal.contextRefs.textRenderEngine = nextEng;
        render();
        return;
      }
      var wizCoverStyleBtn = t.closest('[data-wiz-cover-style]');
      if (wizCoverStyleBtn && ui.taskModal && !ui.taskModal.task) {
        var nextCs = String(wizCoverStyleBtn.dataset.wizCoverStyle || 'xhs_note').trim();
        ui.taskModal.wizCopy = ui.taskModal.wizCopy || {};
        ui.taskModal.wizCopy.coverStyle = nextCs;
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        ui.taskModal.contextRefs.coverStyle = nextCs;
        render();
        return;
      }
      var syncPlatBtn = t.closest('[data-modal-sync-platform]');
      if (syncPlatBtn && ui.taskModal && ui.taskModal.command === 'fetch_metrics') {
        var nextSyncPlat = syncPlatBtn.dataset.modalSyncPlatform === 'douyin' ? 'douyin' : 'xhs';
        ui.taskModal.contextRefs = Object.assign({}, ui.taskModal.contextRefs || {}, { syncPlatform: nextSyncPlat });
        ui.taskModal.prompt = nextSyncPlat === 'xhs'
          ? '连接 Ego (Lite) 扫描小红书千帆在售商品，增量导入知识库缺失商品的主图、SKU 与底价（逐条落库）'
          : '连接 Ego (Lite) 分页扫描抖店「售卖中」商品，仅导入产品库缺失商品卡的完整详情与本地图片（逐条落库）';
        render();
        return;
      }

      var pubPlatBtn = t.closest('[data-modal-pub-platform]');
      if (pubPlatBtn && ui.taskModal && ui.taskModal.command === 'publish_product') {
        var nextPlat = pubPlatBtn.dataset.modalPubPlatform === 'douyin' ? 'douyin' : 'xhs';
        var isProdList = Boolean(ui.taskModal.contextRefs && ui.taskModal.contextRefs.isProductListing);
        ui.taskModal.contextRefs = Object.assign({}, ui.taskModal.contextRefs || {}, { publishPlatform: nextPlat });
        ui.taskModal.prompt = isProdList
          ? (nextPlat === 'xhs'
            ? '通过 Ego (Lite) 将商品上架到小红书千帆店铺（ark.xiaohongshu.com/app-item/good/create）'
            : '通过 Ego (Lite) 将商品上架到抖店后台（fxg.jinritemai.com）')
          : (nextPlat === 'xhs'
            ? '通过 Ego (Lite) 打开小红书千帆发布静态图文（ark.xiaohongshu.com/app-note/publisher）'
            : '通过 Ego (Lite) 发布已勾选图文并挂载商品卡至抖店');
        render();
        return;
      }

      var neLiveModeBtn = t.closest('[data-ne-live-mode]');
      if (neLiveModeBtn) {
        ui.neLiveMode = neLiveModeBtn.dataset.neLiveMode === 'image' ? 'image' : 'live';
        if (ui.neLiveMode !== 'image') ui.neCoverPicker = null;
        render(); return;
      }
      if ((t.closest('#eaConvertNoteLiveBtn') || t.closest('#eaConvertNoteAiLiveBtn')) && ui.neDraft && !ui.neLiveConverting) {
        var useAiLive = !!t.closest('#eaConvertNoteAiLiveBtn');
        ui.neLiveConverting = true;
        render();
        api('/notes/' + encodeURIComponent(ui.neDraft.id) + '/live-photos', {
          method: 'POST',
          body: {
            livePhotoMode: useAiLive ? 'ai' : 'free',
            liveReplicateEditMode: useAiLive && ui.neDraft.viralRefId ? 'product_only' : 'natural',
          },
        }).then(function (res) {
          ui.neLiveConverting = false;
          if (res && res.note) {
            ui.neDraft = Object.assign({}, ui.neDraft, { liveMedia: res.note.liveMedia, hasLivePhoto: res.note.hasLivePhoto });
            ui.neLiveMode = 'live';
          }
          showToast('✓ 已生成 ' + ((res && res.liveCount) || 0) + ' 张 ' + (useAiLive ? 'AI ' : '') + 'Apple 实况图（可点「实况包」下载 .pvt.zip）');
          loadState();
        }).catch(function (err) {
          ui.neLiveConverting = false;
          showToast(err.message || '转换实况图失败');
          render();
        });
        return;
      }
      if (t.closest('[data-wiz-live-toggle]') && ui.taskModal && !ui.taskModal.task) {
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        ui.taskModal.contextRefs.enableLivePhoto = !ui.taskModal.contextRefs.enableLivePhoto;
        if (ui.taskModal.contextRefs.enableLivePhoto && !ui.taskModal.contextRefs.livePhotoMode) {
          ui.taskModal.contextRefs.livePhotoMode = ui.taskModal.contextRefs.viralRefId ? 'ai' : 'free';
          if (ui.taskModal.contextRefs.livePhotoMode === 'ai' && !ui.taskModal.contextRefs.liveReplicateEditMode) {
            ui.taskModal.contextRefs.liveReplicateEditMode = 'product_only';
          }
        }
        render(); return;
      }
      var wizLiveModeBtn = t.closest('[data-wiz-live-mode]');
      if (wizLiveModeBtn && ui.taskModal && !ui.taskModal.task) {
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        ui.taskModal.contextRefs.enableLivePhoto = true;
        ui.taskModal.contextRefs.livePhotoMode = wizLiveModeBtn.dataset.wizLiveMode === 'ai' ? 'ai' : 'free';
        if (ui.taskModal.contextRefs.livePhotoMode === 'ai' && !ui.taskModal.contextRefs.liveReplicateEditMode) {
          ui.taskModal.contextRefs.liveReplicateEditMode = 'product_only';
        }
        render(); return;
      }
      var wizLiveEditBtn = t.closest('[data-wiz-live-edit]');
      if (wizLiveEditBtn && ui.taskModal && !ui.taskModal.task) {
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        var leMode = String(wizLiveEditBtn.dataset.wizLiveEdit || 'product_only');
        ui.taskModal.contextRefs.liveReplicateEditMode = (leMode === 'bg_only' || leMode === 'hand_only' || leMode === 'add_text') ? leMode : 'product_only';
        if (leMode === 'hand_only' && !ui.taskModal.contextRefs.handImageId) {
          var firstHand = ((ui.data && Array.isArray(ui.data.sceneLibrary)) ? ui.data.sceneLibrary : []).find(function (s) { return s && s.image && s.assetKind === 'hand'; });
          if (firstHand) ui.taskModal.contextRefs.handImageId = firstHand.id;
        }
        if (!ui.taskModal.contextRefs.isReplicateModal) {
          ui.taskModal.contextRefs.enableLivePhoto = true;
          ui.taskModal.contextRefs.livePhotoMode = 'ai';
        }
        ui.taskModal.wizMediaDrawer = '';
        render(); return;
      }
      var wizLiveScopeBtn = t.closest('[data-wiz-live-scope]');
      if (wizLiveScopeBtn && ui.taskModal && !ui.taskModal.task) {
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        ui.taskModal.contextRefs.imageMode = wizLiveScopeBtn.dataset.wizLiveScope === 'cover_only' ? 'cover_only' : 'ai_ugc';
        render(); return;
      }
      var wizModeBtn = t.closest('[data-wiz-mode]');
      if (wizModeBtn && ui.taskModal && !ui.taskModal.task) {
        var wm = wizModeBtn.dataset.wizMode;
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        var wmCt = ui.taskModal.contextRefs.contentType === 'video' ? 'video' : (ui.taskModal.contextRefs.contentType === 'note' ? 'note' : 'card');
        if (wm === 'orig') {
          ui.taskModal.contextRefs.sceneImageId = '';
          ui.taskModal.contextRefs.imageEditMode = 'copy_only';
          if (wmCt === 'note') ui.taskModal.contextRefs.imageMode = 'reuse_set';
          if (wmCt === 'video') ui.taskModal.contextRefs.videoMode = 'reuse_main_video';
        } else if (wm === 'copy') {
          ui.taskModal.contextRefs.imageEditMode = 'copy_only';
          if (wmCt === 'note') ui.taskModal.contextRefs.imageMode = 'cover_only';
          if (wmCt === 'video') ui.taskModal.contextRefs.videoMode = 'ai_seedance';
        } else {
          ui.taskModal.contextRefs.imageEditMode = 'bg_only';
          if (wmCt === 'note' && ui.taskModal.contextRefs.imageMode === 'reuse_set') ui.taskModal.contextRefs.imageMode = 'cover_only';
          if (wmCt === 'video' && ui.taskModal.contextRefs.videoMode === 'reuse_main_video') ui.taskModal.contextRefs.videoMode = 'ai_seedance';
          if (!ui.taskModal.contextRefs.sceneImageId && ui.data && Array.isArray(ui.data.sceneLibrary) && ui.data.sceneLibrary[0]) {
            ui.taskModal.contextRefs.sceneImageId = ui.data.sceneLibrary[0].id;
          }
        }
        render();
        refreshModalPromptPreview();
        return;
      }
      var disChip = t.closest('[data-dismiss-task-chip]');
      if (disChip && ui.taskModal) {
        ui.taskModal.chips = ui.taskModal.chips.filter(function (c) { return c.key !== disChip.dataset.dismissTaskChip; });
        render(); return;
      }
      if (t.closest('#eaStartTaskBtn')) { dispatchModalTask(); return; }
      if (t.closest('#eaManualEscalateBtn') && ui.taskModal && ui.taskModal.task) {
        escalateToAgentFallback(ui.taskModal, ui.taskModal.task);
        return;
      }
      if (t.closest('#eaResumeTaskBtn') || t.closest('#eaRefreshQrBtn')) {
        if (ui.taskModal && ui.taskModal.task) {
          var isRefresh = Boolean(t.closest('#eaRefreshQrBtn'));
          api('/tasks/' + encodeURIComponent(ui.taskModal.task.taskId) + '/resume', { method: 'POST', body: { runScript: true } }).then(function (tk) {
            ui.taskModal.task = tk;
            showToast(isRefresh ? '正在重新截取最新登录二维码…' : '已从断点继续极速脚本执行（0 Token）');
            loadState();
            pollActiveTask(tk.taskId);
          }).catch(function (err) { showToast(err.message); });
        }
        return;
      }
      var modOpenProf = t.closest('[data-modal-open-profile]');
      if (modOpenProf) {
        stopTaskPolling();
        ui.taskModal = null;
        openProductDetail(modOpenProf.dataset.modalOpenProfile, 'launch');
        return;
      }
      var modOpenNote = t.closest('[data-modal-open-note]');
      if (modOpenNote) {
        stopTaskPolling();
        ui.taskModal = null;
        openNoteDetail(modOpenNote.dataset.modalOpenNote, 'launch');
        return;
      }
      var modOpenVideo = t.closest('[data-modal-open-video]');
      if (modOpenVideo) {
        stopTaskPolling();
        ui.taskModal = null;
        openVideoDetail(modOpenVideo.dataset.modalOpenVideo, 'launch');
        return;
      }
      var restoreVideoCoverBtn = t.closest('[data-restore-video-cover-id]');
      if (restoreVideoCoverBtn) {
        var rvcId = restoreVideoCoverBtn.dataset.restoreVideoCoverId;
        var rvcImg = restoreVideoCoverBtn.dataset.restoreVideoCoverImg || '';
        api('/videos/' + encodeURIComponent(rvcId) + '/replace-cover', {
          method: 'POST',
          body: { newCoverImage: rvcImg },
        }).then(function () {
          showToast('已恢复旧版视频封面');
          loadState().then(function () {
            if (ui.veDraft && ui.veDraft.id === rvcId) {
              var lv = getVideo(rvcId);
              if (lv) ui.veDraft.coverImage = lv.coverImage;
              render();
            }
          });
        }).catch(function (err) { showToast('恢复失败：' + err.message); });
        return;
      }
      var restoreVideoBtn = t.closest('[data-restore-video-id]');
      if (restoreVideoBtn) {
        var rvId = restoreVideoBtn.dataset.restoreVideoId;
        var rvFile = restoreVideoBtn.dataset.restoreVideoFile || '';
        api('/videos/' + encodeURIComponent(rvId) + '/replace-video', {
          method: 'POST',
          body: { newVideoFile: rvFile },
        }).then(function () {
          showToast('已恢复旧版带货视频');
          loadState().then(function () {
            if (ui.veDraft && ui.veDraft.id === rvId) {
              var lv = getVideo(rvId);
              if (lv) ui.veDraft.videoFile = lv.videoFile;
              render();
            }
          });
        }).catch(function (err) { showToast('恢复失败：' + err.message); });
        return;
      }
      var restoreNoteBtn = t.closest('[data-restore-note-slot]');
      if (restoreNoteBtn) {
        var rnId = restoreNoteBtn.dataset.restoreNoteSlot;
        var rnIdx = Number(restoreNoteBtn.dataset.restoreSlotIdx || 0);
        var rnImg = restoreNoteBtn.dataset.restoreSlotImg || '';
        api('/notes/' + encodeURIComponent(rnId) + '/replace-image', {
          method: 'POST',
          body: { slotIndex: rnIdx, newImage: rnImg },
        }).then(function () {
          showToast('已恢复第 ' + (rnIdx + 1) + ' 张图文配图为旧图');
          loadState().then(function () {
            if (ui.neDraft && ui.neDraft.id === rnId) {
              var ln = getNote(rnId);
              if (ln && Array.isArray(ln.images)) ui.neDraft.images = ln.images.slice();
              render();
            }
          });
        }).catch(function (err) { showToast('恢复失败：' + err.message); });
        return;
      }
      var restoreSlotBtn = t.closest('[data-restore-slot-profile]');
      if (restoreSlotBtn) {
        var rsPid = restoreSlotBtn.dataset.restoreSlotProfile;
        var rsIdx = Number(restoreSlotBtn.dataset.restoreSlotIdx || 0);
        var rsImg = restoreSlotBtn.dataset.restoreSlotImg || '';
        api('/profiles/' + encodeURIComponent(rsPid) + '/replace-image', {
          method: 'POST',
          body: { slotIndex: rsIdx, newImage: rsImg },
        }).then(function () {
          showToast('已恢复第 ' + (rsIdx + 1) + ' 张主图为旧图');
          loadState().then(function () {
            if (ui.peDraft && ui.peDraft.id === rsPid) {
              var lp = getProfile(rsPid);
              if (lp && Array.isArray(lp.mainImages)) {
                ui.peDraft.mainImages = lp.mainImages.slice();
                if (Array.isArray(lp.specs)) ui.peDraft.specs = JSON.parse(JSON.stringify(lp.specs));
                if (Array.isArray(lp.imageSets)) ui.peDraft.imageSets = JSON.parse(JSON.stringify(lp.imageSets));
                if (lp.activeImageSetId) ui.peDraft.activeImageSetId = lp.activeImageSetId;
              }
              render();
            }
          });
        }).catch(function (err) { showToast('恢复失败：' + err.message); });
        return;
      }

      if (t.closest('#eaTaskDoneGotoBtn') && ui.taskModal) {
        var isRegenVideoDone2 = Boolean(ui.taskModal.contextRefs && (ui.taskModal.contextRefs.mode === 'regenerate_video' || ui.taskModal.contextRefs.mode === 'regenerate_video_cover'));
        if (isRegenVideoDone2) {
          var rvId2 = ui.taskModal.contextRefs.videoId;
          stopTaskPolling();
          ui.taskModal = null;
          loadState().then(function () {
            openVideoDetail(rvId2, ui.returnTab || 'launch');
          });
          return;
        }
        var isRegenNoteSlotDone = Boolean(ui.taskModal.contextRefs && ui.taskModal.contextRefs.mode === 'regenerate_note_slot');
        if (isRegenNoteSlotDone) {
          var rnId2 = ui.taskModal.contextRefs.noteId;
          var rnSlot2 = Number(ui.taskModal.contextRefs.slotIndex || 0);
          stopTaskPolling();
          ui.taskModal = null;
          loadState().then(function () {
            openNoteDetail(rnId2, ui.returnTab || 'launch');
            ui.neHeroIdx = rnSlot2;
            render();
          });
          return;
        }
        var isRegenSlotDone = Boolean(ui.taskModal.contextRefs && ui.taskModal.contextRefs.mode === 'regenerate_slot');
        if (isRegenSlotDone) {
          var rpId = ui.taskModal.contextRefs.profileId;
          var rpSlot = Number(ui.taskModal.contextRefs.slotIndex || 0);
          stopTaskPolling();
          ui.taskModal = null;
          loadState().then(function () {
            openProductDetail(rpId, ui.returnTab || 'assets');
            ui.peHeroIdx = rpSlot;
            ui.pePreviewSource = 'main';
            render();
          });
          return;
        }
        var isSyncProd = Boolean(ui.taskModal.contextRefs && ui.taskModal.contextRefs.mode === 'sync_products');
        var targetTab = ui.taskModal.command === 'generate_image' ? 'launch' : isSyncProd ? 'assets' : 'race';
        stopTaskPolling();
        ui.taskModal = null;
        ui.page = 'tabs';
        ui.tab = targetTab;
        if (targetTab === 'launch') ui.launchSub = 'pending';
        render();
        return;
      }

      if (t.closest('#eaToastUndoBtn') && ui.toast && typeof ui.toast.onUndo === 'function') {
        var fn = ui.toast.onUndo;
        ui.toast = null;
        fn();
        render();
        return;
      }

      var editSclBtn = t.closest('[data-edit-scl]');
      if (editSclBtn) {
        var edSclId = editSclBtn.dataset.editScl;
        ui.sceneLibEditingId = ui.sceneLibEditingId === edSclId ? '' : edSclId;
        render();
        return;
      }
      var delSclEarly = t.closest('[data-del-scl]');
      if (delSclEarly) {
        var delEarlyId = delSclEarly.dataset.delScl;
        if (ui.sceneLibEditingId === delEarlyId) ui.sceneLibEditingId = '';
        api('/scene-library/' + encodeURIComponent(delEarlyId), { method: 'DELETE' })
          .then(function () {
            showToast('已删除该实拍场景图');
            loadState();
          })
          .catch(function (err) { showToast(err.message); });
        return;
      }

      var pvGroupEl = t.closest('[data-preview-group]');
      if (pvGroupEl) {
        openImgPreviewGroup(pvGroupEl.dataset.previewGroup, Number(pvGroupEl.dataset.previewIdx || 0));
        return;
      }
      var pvImgEl = t.closest('[data-preview-img]');
      if (pvImgEl && pvImgEl.dataset.previewImg) {
        openImgPreview([{ src: pvImgEl.dataset.previewImg, label: pvImgEl.dataset.previewLabel || '' }], 0);
        return;
      }

      // Race Today Action Bar filter toggle (from Home 动态 or Published toolbar)
      var raceActFilterBtn = t.closest('[data-race-action-filter]');
      if (raceActFilterBtn) {
        var rKey = raceActFilterBtn.dataset.raceActionFilter;
        if (ui.tab !== 'launch' || ui.launchSub !== 'published') {
          ui.tab = 'launch';
          ui.launchSub = 'published';
          ui.detail = null;
          ui.raceView = 'all';
          ui.raceFilter = rKey || 'all';
        } else {
          ui.raceView = 'all';
          ui.raceFilter = (rKey === 'all' || ui.raceFilter === rKey) ? 'all' : rKey;
        }
        render();
        return;
      }

      // Launch Queue Lightbox inline toggle check & open detail
      var lbToggleQ = t.closest('[data-lightbox-toggle-queue]');
      if (lbToggleQ && ui.data && Array.isArray(ui.data.queue)) {
        var lbQid = lbToggleQ.dataset.lightboxToggleQueue;
        var lbQItem = ui.data.queue.find(function (q) { return q.id === lbQid; });
        if (lbQItem) {
          var nextChk = !lbQItem.checked;
          lbQItem.checked = nextChk;
          render();
          api('/queue/' + encodeURIComponent(lbQid), { method: 'PATCH', body: { checked: nextChk } })
            .then(function () { loadState(); })
            .catch(function (err) { showToast(err.message); loadState(); });
        }
        return;
      }
      var lbOpenQ = t.closest('[data-lightbox-open-queue]');
      if (lbOpenQ && ui.data && Array.isArray(ui.data.queue)) {
        var openQid = lbOpenQ.dataset.lightboxOpenQueue;
        var openQItem = ui.data.queue.find(function (q) { return q.id === openQid; });
        ui.imgPreview = null;
        if (openQItem) {
          if (openQItem.contentType === 'video' || openQItem.videoId) openVideoDetail(openQItem.videoId, 'launch');
          else if (openQItem.contentType === 'note' || openQItem.noteId) openNoteDetail(openQItem.noteId, 'launch');
          else openProductDetail(openQItem.baseProfileId, 'launch', openQItem.imageSetId || '');
        } else {
          render();
        }
        return;
      }

      // 配置页二级子标签：产品 | 案例 | 素材 | 系统
      var assetsSubBtn = t.closest('[data-assets-sub]');
      if (assetsSubBtn) {
        var nextSub = assetsSubBtn.dataset.assetsSub;
        if (nextSub === 'model' || nextSub === 'platform') nextSub = 'system';
        ui.assetsSubTab = ['products', 'cases', 'media', 'system'].includes(nextSub)
          ? nextSub
          : (nextSub === 'scenes' ? 'cases' : 'products');
        if (ui.assetsSubTab === 'system') {
          ensureCfgDraft();
          ensureLlmMeta();
          loadJimengMeta(false);
          ensurePlatformRows();
        }
        render();
        return;
      }
      if (t.closest('#eaSavePhotosWatchBtn')) {
        var enEl = container.querySelector('#eaCfgPhotosEnabled');
        var asmEl = container.querySelector('#eaCfgPhotosAssembleCard');
        var pubEl = container.querySelector('#eaCfgPhotosAutoPublish');
        var albEl = container.querySelector('#eaCfgPhotosAlbum');
        var minEl = container.querySelector('#eaCfgPhotosMinCount');
        var albumName = String(albEl ? albEl.value : '').trim() || '产品图';
        var minCnt = Math.max(1, Math.min(30, Number(minEl ? minEl.value : 6) || 6));
        api('/photos-watch', {
          method: 'PATCH',
          body: {
            enabled: Boolean(enEl ? enEl.checked : true),
            autoAssembleCard: Boolean(asmEl ? asmEl.checked : true),
            autoPublishCard: Boolean(pubEl ? pubEl.checked : true),
            albumName: albumName,
            minNewLiveCount: minCnt,
          },
        }).then(function () {
          showToast('相册导入配置已保存（相册「' + albumName + '」 · 每轮导入 ' + minCnt + ' 张）');
          loadState();
        }).catch(function (err) {
          showToast('保存失败：' + (err && err.message ? err.message : String(err)));
        });
        return;
      }
      if (t.closest('#eaCheckPhotosWatchBtn') && !ui.photosWatchChecking) {
        ui.photosWatchChecking = true;
        render();
        api('/photos-watch/check', { method: 'POST', body: {} }).then(function (res) {
          ui.photosWatchChecking = false;
          if (res && res.triggered) {
            showToast('已从相册导入 ' + res.importedCount + ' 张实况并启动组装');
          } else if (res && res.ok) {
            showToast('检测完成：当前新增 ' + Number(res.newCount || 0) + ' 张实况（阈值 ' + Number(res.minNewLiveCount || 6) + ' 张）');
          } else {
            showToast((res && res.reason) || '检测失败');
          }
          loadState();
        }).catch(function (err) {
          ui.photosWatchChecking = false;
          showToast('检测失败：' + (err && err.message ? err.message : String(err)));
          render();
        });
        return;
      }
      if (t.closest('#eaToggleDashFeedBtn')) {
        ui.dashFeedExpanded = !ui.dashFeedExpanded;
        render();
        return;
      }
      if (t.closest('#eaToggleRulesAdvBtn')) {
        ui.rulesAdvOpen = !ui.rulesAdvOpen;
        render();
        return;
      }
      var apPresetBtn = t.closest('[data-ap-preset]');
      if (apPresetBtn) {
        var presetKey = apPresetBtn.dataset.apPreset;
        var presetPatch = presetKey === 'scale'
          ? { enabled: true, intervalMin: 15, dailyLiveTarget: 10, dailyNoteTarget: 5, autoPatrol: true, autoGenerateLive: true, autoAssembleNote: true, autoSyncMetrics: true, autoEvolve: true }
          : (presetKey === 'light'
            ? { enabled: true, intervalMin: 30, dailyLiveTarget: 3, dailyNoteTarget: 2, autoPatrol: true, autoGenerateLive: true, autoAssembleNote: true, autoSyncMetrics: true, autoEvolve: true }
            : { enabled: false });
        api('/autopilot', { method: 'PATCH', body: presetPatch }).then(function () {
          showToast(presetKey === 'scale' ? '已切换至「放量模式」' : (presetKey === 'light' ? '已切换至「省心模式」' : '已暂停自动驾驶'));
          loadState();
        }).catch(function (err) {
          showToast('切换失败：' + (err && err.message ? err.message : String(err)));
        });
        return;
      }
      if (t.closest('#eaApToggleBtn')) {
        var curApEn = Boolean(ui.data && ui.data.autopilot && ui.data.autopilot.enabled);
        openApConfirmModal(curApEn ? 'manage' : 'enable');
        return;
      }
      if (t.closest('#eaApPauseBtn') && ui.apConfirmModal && !ui.apConfirmModal.submitting) {
        ui.apConfirmModal.submitting = true;
        render();
        api('/autopilot', { method: 'PATCH', body: { enabled: false } }).then(function () {
          ui.apConfirmModal = null;
          showToast('已暂停自动驾驶');
          loadState();
        }).catch(function (err) {
          if (ui.apConfirmModal) ui.apConfirmModal.submitting = false;
          showToast('暂停失败：' + (err && err.message ? err.message : String(err)));
          render();
        });
        return;
      }
      if (t.closest('#eaApTickBtn')) {
        openApConfirmModal('tick');
        return;
      }
      if (t.id === 'eaApConfirmBackdrop' || t.closest('#eaCloseApConfirmBtn') || t.closest('#eaCancelApConfirmBtn')) {
        ui.apConfirmModal = null;
        render();
        return;
      }
      if (t.closest('#eaApAuthResolvedBtn') && ui.apConfirmModal && !ui.apConfirmModal.authClearing) {
        var cmAuth = ui.apConfirmModal;
        var cmAuthMode = cmAuth.mode || 'enable';
        cmAuth.authClearing = true;
        render();
        api('/autopilot/auth-resolved', { method: 'POST', body: {} }).then(function () {
          showToast('已确认登录，正在刷新巡航预览');
          openApConfirmModal(cmAuthMode);
        }).catch(function (err) {
          if (ui.apConfirmModal) {
            ui.apConfirmModal.authClearing = false;
            render();
          }
          showToast('刷新失败：' + (err && err.message ? err.message : String(err)));
        });
        return;
      }
      if (t.closest('#eaApConfirmSubmitBtn') && ui.apConfirmModal && !ui.apConfirmModal.submitting) {
        var cmSub = ui.apConfirmModal;
        var allowedTypes = (cmSub.actions || [])
          .filter(function (a) { return a && !a.readonly && a.checked !== false; })
          .map(function (a) { return a.type; });
        cmSub.submitting = true;
        render();
        if (cmSub.mode === 'enable' || cmSub.mode === 'manage') {
          var rulePatch = { enabled: true };
          (cmSub.rules || []).forEach(function (rl) {
            if (rl && rl.key) rulePatch[rl.key] = Boolean(rl.enabled);
          });
          var ivModal = container.querySelector('#eaApModalInterval');
          var lvModal = container.querySelector('#eaApModalLiveTarget');
          var ntModal = container.querySelector('#eaApModalNoteTarget');
          if (ivModal) rulePatch.intervalMin = Math.max(5, Math.min(240, Number(ivModal.value || 30)));
          if (lvModal) rulePatch.dailyLiveTarget = Math.max(1, Math.min(30, Number(lvModal.value || 3)));
          if (ntModal) rulePatch.dailyNoteTarget = Math.max(1, Math.min(20, Number(ntModal.value || 2)));
          api('/autopilot', { method: 'PATCH', body: rulePatch }).then(function () {
            if (cmSub.mode === 'enable' && allowedTypes.length > 0) {
              return api('/autopilot/tick', { method: 'POST', body: { allowedTypes: allowedTypes } });
            }
            return null;
          }).then(function (tickRes) {
            ui.apConfirmModal = null;
            var msg = cmSub.mode === 'manage'
              ? '已保存自动驾驶设置'
              : ((tickRes && Array.isArray(tickRes.actionsTaken) && tickRes.actionsTaken.length)
                ? ('已开启自动驾驶 · ' + tickRes.actionsTaken.join('；'))
                : '已开启自动驾驶');
            showToast(msg);
            loadState();
          }).catch(function (err) {
            if (ui.apConfirmModal) ui.apConfirmModal.submitting = false;
            showToast((cmSub.mode === 'manage' ? '保存失败：' : '开启失败：') + (err && err.message ? err.message : String(err)));
            render();
          });
        } else {
          ui.apTicking = true;
          api('/autopilot/tick', { method: 'POST', body: { allowedTypes: allowedTypes } }).then(function (res) {
            ui.apTicking = false;
            ui.apConfirmModal = null;
            var acts = (res && Array.isArray(res.actionsTaken) && res.actionsTaken.length) ? res.actionsTaken.join('；') : '巡航完成';
            showToast(acts);
            loadState();
          }).catch(function (err) {
            ui.apTicking = false;
            if (ui.apConfirmModal) ui.apConfirmModal.submitting = false;
            showToast('巡航失败：' + (err && err.message ? err.message : String(err)));
            render();
          });
        }
        return;
      }
      if (t.closest('#eaDashPlusBtn')) {
        ui.dashComp.plusOpen = !ui.dashComp.plusOpen;
        ui.dashComp.swapSlot = '';
        ui.dashComp.modeMenuOpen = false;
        ui.dashComp.modelMenuOpen = false;
        render();
        return;
      }
      var dashOpenSwapBtn = t.closest('[data-dash-open-swap]');
      if (dashOpenSwapBtn && !t.closest('[data-dash-rm-chip]')) {
        var swKey = dashOpenSwapBtn.dataset.dashOpenSwap || '';
        ui.dashComp.swapSlot = (ui.dashComp.swapSlot === swKey) ? '' : swKey;
        ui.dashComp.plusOpen = false;
        ui.dashComp.modeMenuOpen = false;
        ui.dashComp.modelMenuOpen = false;
        render();
        return;
      }
      var dashAddActBtn = t.closest('[data-dash-add-action]');
      if (dashAddActBtn) {
        var addKind = dashAddActBtn.dataset.dashAddAction || '';
        ui.dashComp.plusOpen = false;
        ui.dashComp.uploadTarget = addKind;
        if (addKind === 'live') {
          var upLiveEl0 = container.querySelector('#eaDashUploadLiveInput');
          if (upLiveEl0) upLiveEl0.click();
        } else {
          var upRefEl0 = container.querySelector('#eaDashUploadRefInput');
          if (upRefEl0) upRefEl0.click();
        }
        render();
        return;
      }
      if (t.closest('#eaDashModeBtn')) {
        ui.dashComp.modeMenuOpen = !ui.dashComp.modeMenuOpen;
        ui.dashComp.plusOpen = false;
        ui.dashComp.swapSlot = '';
        ui.dashComp.modelMenuOpen = false;
        render();
        return;
      }
      if (t.closest('#eaDashModelBtn')) {
        ui.dashComp.modelMenuOpen = !ui.dashComp.modelMenuOpen;
        ui.dashComp.plusOpen = false;
        ui.dashComp.swapSlot = '';
        ui.dashComp.modeMenuOpen = false;
        if (ui.dashComp.modelMenuOpen && ui.dashComp.mode === 'auto' && !(Array.isArray(ui.dashComp.refLives) && ui.dashComp.refLives.length) && !ui.llmMeta && !ui.llmMetaLoading) {
          ensureLlmMeta();
        }
        render();
        return;
      }
      var dashSetModeBtn = t.closest('[data-dash-set-mode]');
      if (dashSetModeBtn) {
        var nextMode = dashSetModeBtn.dataset.dashSetMode || 'auto';
        ui.dashComp.mode = nextMode;
        ui.dashComp.modeMenuOpen = false;
        ui.dashComp.swapSlot = '';
        if (nextMode === 'auto') {
          ui.dashComp.refLives = [];
        } else {
          if (!Array.isArray(ui.dashComp.refLives) || !ui.dashComp.refLives.length) {
            var poolInit = buildCaseLivePool(ui.data);
            if (poolInit.flat[0]) ui.dashComp.refLives = [poolInit.flat[0]];
          }
          if (nextMode === 'product_only' && (!Array.isArray(ui.dashComp.refProductImages) || !ui.dashComp.refProductImages.length)) {
            var fp0 = (ui.data && Array.isArray(ui.data.baseProfiles) && ui.data.baseProfiles[0]) || null;
            if (fp0 && Array.isArray(fp0.mainImages) && fp0.mainImages[0]) {
              ui.dashComp.refProfileId = fp0.id;
              ui.dashComp.refProductImages = [fp0.mainImages[0]];
            }
          } else if (nextMode === 'bg_only' && !ui.dashComp.refSceneId) {
            var firstBg0 = ((ui.data && Array.isArray(ui.data.sceneLibrary)) ? ui.data.sceneLibrary : []).find(function (s) { return s && s.image && s.assetKind !== 'pain' && s.assetKind !== 'hand'; });
            if (firstBg0) ui.dashComp.refSceneId = firstBg0.id;
          } else if (nextMode === 'hand_only' && !ui.dashComp.refHandId) {
            var firstHd0 = ((ui.data && Array.isArray(ui.data.sceneLibrary)) ? ui.data.sceneLibrary : []).find(function (s) { return s && s.image && s.assetKind === 'hand'; });
            if (firstHd0) ui.dashComp.refHandId = firstHd0.id;
          }
        }
        render();
        return;
      }
      var dashSetVmBtn = t.closest('[data-dash-set-vmodel]');
      if (dashSetVmBtn) {
        ui.dashComp.videoModel = dashSetVmBtn.dataset.dashSetVmodel || '';
        ui.dashComp.modelMenuOpen = false;
        render();
        return;
      }
      var dashSetVrBtn = t.closest('[data-dash-set-vres]');
      if (dashSetVrBtn) {
        ui.dashComp.videoResolution = dashSetVrBtn.dataset.dashSetVres || '720p';
        render();
        return;
      }
      var dashSetLlmBtn = t.closest('[data-dash-set-llm]');
      if (dashSetLlmBtn) {
        ui.dashComp.llmModelKey = dashSetLlmBtn.dataset.dashSetLlm || '';
        ui.dashComp.modelMenuOpen = false;
        render();
        return;
      }
      var dashPickLiveBtn = t.closest('[data-dash-pick-live]');
      if (dashPickLiveBtn) {
        var pkId = String(dashPickLiveBtn.dataset.dashPickLive || '');
        var poolPick = buildCaseLivePool(ui.data);
        var foundLv = poolPick.flat.find(function (x) { return x.id === pkId; });
        if (foundLv) {
          var curArr = (Array.isArray(ui.dashComp.refLives) && ui.dashComp.refLives.length)
            ? ui.dashComp.refLives.slice()
            : (poolPick.flat[0] ? [poolPick.flat[0]] : []);
          var existIdx = curArr.findIndex(function (x) { return x && x.id === pkId; });
          if (existIdx >= 0) {
            if (curArr.length > 1) curArr.splice(existIdx, 1);
          } else {
            curArr.push(foundLv);
          }
          ui.dashComp.refLives = curArr;
          if (ui.dashComp.mode === 'auto') ui.dashComp.mode = 'product_only';
        }
        render();
        return;
      }
      var dashToggleCaseBtn = t.closest('[data-dash-toggle-case-lives]');
      if (dashToggleCaseBtn) {
        var targetCaseId = String(dashToggleCaseBtn.dataset.dashToggleCaseLives || '');
        var poolGrp = buildCaseLivePool(ui.data);
        var grpObj = poolGrp.groups.find(function (g) { return g.caseId === targetCaseId; });
        if (grpObj && grpObj.items.length > 0) {
          var curSel = (Array.isArray(ui.dashComp.refLives) && ui.dashComp.refLives.length)
            ? ui.dashComp.refLives.slice()
            : (poolGrp.flat[0] ? [poolGrp.flat[0]] : []);
          var curIdSet = {};
          curSel.forEach(function (x) { if (x && x.id) curIdSet[x.id] = true; });
          var allSelectedInGrp = grpObj.items.every(function (it) { return Boolean(curIdSet[it.id]); });
          if (allSelectedInGrp) {
            var remaining = curSel.filter(function (x) { return x && x.caseId !== targetCaseId; });
            if (remaining.length > 0) ui.dashComp.refLives = remaining;
            else ui.dashComp.refLives = [grpObj.items[0]];
          } else {
            grpObj.items.forEach(function (it) {
              if (!curIdSet[it.id]) { curSel.push(it); curIdSet[it.id] = true; }
            });
            ui.dashComp.refLives = curSel;
          }
          if (ui.dashComp.mode === 'auto') ui.dashComp.mode = 'product_only';
        }
        render();
        return;
      }
      var dashLiveBatchBtn = t.closest('[data-dash-live-batch-sel]');
      if (dashLiveBatchBtn) {
        var bMode = dashLiveBatchBtn.dataset.dashLiveBatchSel;
        var poolAll = buildCaseLivePool(ui.data);
        if (bMode === 'all' && poolAll.flat.length > 0) {
          ui.dashComp.refLives = poolAll.flat.slice();
        } else if (bMode === 'one') {
          var keepOne = (Array.isArray(ui.dashComp.refLives) && ui.dashComp.refLives[0]) || poolAll.flat[0] || null;
          ui.dashComp.refLives = keepOne ? [keepOne] : [];
        }
        render();
        return;
      }
      var dashToggleProdGrpBtn = t.closest('[data-dash-toggle-prod-group]');
      if (dashToggleProdGrpBtn) {
        var tgPid = String(dashToggleProdGrpBtn.dataset.dashToggleProdGroup || '');
        var pGrps = buildProductImgGroups(ui.data);
        var pGrp = pGrps.groups.find(function (g) { return g.profileId === tgPid; });
        if (pGrp && pGrp.items.length > 0) {
          var curPImgs = Array.isArray(ui.dashComp.refProductImages) ? ui.dashComp.refProductImages.slice() : [];
          var pickTarget = pGrp.items.slice(0, 4).map(function (x) { return x.image; });
          var allIn = pickTarget.every(function (fn) { return curPImgs.indexOf(fn) >= 0; });
          if (allIn) {
            ui.dashComp.refProductImages = [pGrp.items[0].image];
          } else {
            ui.dashComp.refProductImages = pickTarget;
          }
          ui.dashComp.refProfileId = tgPid;
          if (ui.dashComp.mode === 'auto') ui.dashComp.mode = 'product_only';
        }
        render();
        return;
      }
      var dashProdBatchBtn = t.closest('[data-dash-prod-batch-sel]');
      if (dashProdBatchBtn) {
        var curOne = (Array.isArray(ui.dashComp.refProductImages) && ui.dashComp.refProductImages[0]) || '';
        ui.dashComp.refProductImages = curOne ? [curOne] : [];
        render();
        return;
      }
      var dashPickProdBtn = t.closest('[data-dash-pick-prod]');
      if (dashPickProdBtn) {
        var pParts = String(dashPickProdBtn.dataset.dashPickProd || '').split('::');
        var pPid = pParts[0] || '';
        var pImg = pParts[1] || '';
        if (pImg) {
          var arr = Array.isArray(ui.dashComp.refProductImages) ? ui.dashComp.refProductImages.slice() : [];
          var ix = arr.indexOf(pImg);
          if (ix >= 0) {
            if (arr.length > 1) arr.splice(ix, 1);
          } else if (arr.length < 4) arr.push(pImg);
          else { arr.shift(); arr.push(pImg); }
          ui.dashComp.refProductImages = arr;
          if (pPid) ui.dashComp.refProfileId = pPid;
          if (ui.dashComp.mode === 'auto') ui.dashComp.mode = 'product_only';
        }
        render();
        return;
      }
      var dashPickBgBtn = t.closest('[data-dash-pick-bg]');
      if (dashPickBgBtn) {
        ui.dashComp.refSceneId = dashPickBgBtn.dataset.dashPickBg || '';
        ui.dashComp.mode = 'bg_only';
        ui.dashComp.swapSlot = '';
        render();
        return;
      }
      var dashPickHandBtn = t.closest('[data-dash-pick-hand]');
      if (dashPickHandBtn) {
        ui.dashComp.refHandId = dashPickHandBtn.dataset.dashPickHand || '';
        ui.dashComp.mode = 'hand_only';
        ui.dashComp.swapSlot = '';
        render();
        return;
      }
      var dashRmChipBtn = t.closest('[data-dash-rm-chip]');
      if (dashRmChipBtn) {
        e.stopPropagation();
        var rmKey = String(dashRmChipBtn.dataset.dashRmChip || '');
        if (rmKey.startsWith('prod:')) {
          var rmFn = rmKey.slice(5);
          if (Array.isArray(ui.dashComp.refProductImages) && ui.dashComp.refProductImages.length > 1) {
            ui.dashComp.refProductImages = ui.dashComp.refProductImages.filter(function (x) { return x !== rmFn; });
          }
        }
        render();
        return;
      }
      var dashSlashBtn = t.closest('[data-dash-slash]');
      if (dashSlashBtn) {
        var slAct = String(dashSlashBtn.dataset.dashSlash || '');
        ui.dashComp.plusOpen = false;
        ui.dashComp.swapSlot = '';
        if (slAct.startsWith('mode:')) {
          ui.dashComp.mode = slAct.slice(5);
          ui.dashComp.cmdFilled = false;
          ui.apCommandText = '';
          render();
          return;
        }
        if (slAct.startsWith('cmd:')) {
          var filledCmd = slAct.slice(4).trim();
          ui.apCommandText = filledCmd.startsWith('/') ? filledCmd : ('/' + filledCmd);
          ui.dashComp.mode = 'auto';
          ui.dashComp.refLives = [];
          ui.dashComp.cmdFilled = true;
          render();
          var inpAfterSl = container.querySelector('#eaApCommandInput');
          if (inpAfterSl) {
            inpAfterSl.focus();
            try { inpAfterSl.setSelectionRange(inpAfterSl.value.length, inpAfterSl.value.length); } catch (_) {}
          }
          return;
        }
      }
      var dashMentionBtn = t.closest('[data-dash-mention]');
      if (dashMentionBtn) {
        var mSpec = String(dashMentionBtn.dataset.dashMention || '');
        var sepIdx = mSpec.indexOf('|');
        var mKind = sepIdx > 0 ? mSpec.slice(0, sepIdx) : '';
        var mVal = sepIdx > 0 ? mSpec.slice(sepIdx + 1) : '';
        ui.apCommandText = String(ui.apCommandText || '').replace(/@[^\s@]*$/, '').trim();
        if (mKind === 'live') {
          var poolM = buildCaseLivePool(ui.data);
          var mFound = poolM.flat.find(function (x) { return x.id === mVal; });
          if (mFound) {
            var curM = Array.isArray(ui.dashComp.refLives) ? ui.dashComp.refLives.slice() : [];
            if (!curM.some(function (x) { return x && x.id === mFound.id; })) curM.push(mFound);
            ui.dashComp.refLives = curM;
          }
          if (ui.dashComp.mode === 'auto') ui.dashComp.mode = 'product_only';
        } else if (mKind === 'prod') {
          var pp = mVal.split('::');
          if (pp[1]) {
            var pa = Array.isArray(ui.dashComp.refProductImages) ? ui.dashComp.refProductImages.slice() : [];
            if (pa.indexOf(pp[1]) < 0) pa.push(pp[1]);
            ui.dashComp.refProductImages = pa.slice(0, 4);
            if (pp[0]) ui.dashComp.refProfileId = pp[0];
            if (ui.dashComp.mode === 'auto') ui.dashComp.mode = 'product_only';
          }
        } else if (mKind === 'bg') {
          ui.dashComp.refSceneId = mVal;
          ui.dashComp.mode = 'bg_only';
        }
        render();
        var inpAfterM = container.querySelector('#eaApCommandInput');
        if (inpAfterM) inpAfterM.focus();
        return;
      }
      if (t.closest('#eaDashTriggerUploadLiveBtn')) {
        var upLiveEl = container.querySelector('#eaDashUploadLiveInput');
        if (upLiveEl) upLiveEl.click();
        return;
      }
      if (t.closest('#eaDashTriggerUploadRefBtn')) {
        var upRefEl = container.querySelector('#eaDashUploadRefInput');
        if (upRefEl) upRefEl.click();
        return;
      }
      if (t.closest('#eaApCommandSendBtn')) {
        var cmdEl = container.querySelector('#eaApCommandInput');
        var cmdText = String((cmdEl && cmdEl.value) || ui.apCommandText || '').trim();
        var dcNow = ui.dashComp || { mode: 'auto', refLives: [] };
        dcNow.plusOpen = false;
        dcNow.swapSlot = '';
        dcNow.modeMenuOpen = false;
        dcNow.modelMenuOpen = false;
        var selLivesList = Array.isArray(dcNow.refLives) ? dcNow.refLives.filter(function (x) { return x && x.video; }) : [];
        var runLiveQuickGen = dcNow.mode !== 'auto' || selLivesList.length > 0;
        if (runLiveQuickGen) {
          if (!selLivesList.length) {
            var poolSub = buildCaseLivePool(ui.data);
            if (poolSub.flat[0]) selLivesList = [poolSub.flat[0]];
          }
          if (!selLivesList.length) {
            showToast('暂无实况案例，请先在案例库添加、上传或将素材/实况图文设为案例');
            dcNow.swapSlot = 'live';
            render();
            return;
          }
          var liveEditMode = dcNow.mode === 'auto' ? 'product_only' : dcNow.mode;
          var targetPid = dcNow.refProfileId || (ui.data && ui.data.baseProfiles && ui.data.baseProfiles[0] && ui.data.baseProfiles[0].id) || '';
          var targetProd = targetPid ? getProfile(targetPid) : null;
          var prodImgs = (Array.isArray(dcNow.refProductImages) && dcNow.refProductImages.length > 0)
            ? dcNow.refProductImages.slice()
            : ((targetProd && Array.isArray(targetProd.mainImages) && targetProd.mainImages[0]) ? [targetProd.mainImages[0]] : []);
          var scLib = (ui.data && Array.isArray(ui.data.sceneLibrary)) ? ui.data.sceneLibrary : [];
          var targetSceneId = dcNow.refSceneId || ((scLib.find(function (s) { return s && s.image && s.assetKind !== 'pain' && s.assetKind !== 'hand'; }) || {}).id || '');
          var targetHandId = dcNow.refHandId || ((scLib.find(function (s) { return s && s.image && s.assetKind === 'hand'; }) || {}).id || '');
          if (liveEditMode === 'bg_only' && !targetSceneId) {
            showToast('请先选择或上传 1 张背景图');
            dcNow.swapSlot = 'bg';
            render();
            return;
          }
          if (liveEditMode === 'hand_only' && !targetHandId) {
            showToast('请先选择或上传 1 张手模参考图');
            dcNow.swapSlot = 'hand';
            render();
            return;
          }
          var mcG = (ui.data && ui.data.modelConfig) || {};
          var effVm = dcNow.videoModel || mcG.videoModel || 'dreamina_seedance_40_vision';
          var effVr = dcNow.videoResolution || mcG.videoResolution || '720p';
          // Chunk into batches of max 9 slides (backend supports up to 9 slides per graphic note)
          var batches = [];
          for (var bi = 0; bi < selLivesList.length; bi += 9) {
            batches.push(selLivesList.slice(bi, bi + 9));
          }
          ui.apCommandSending = true;
          render();
          Promise.all(batches.map(function (batchSlides, bIdx) {
            var baseTit = batchSlides.length === 1
              ? (batchSlides[0].title || (targetProd ? (targetProd.shortTitle || targetProd.title) : '实况复刻'))
              : ((batchSlides[0].caseTitle || (targetProd ? (targetProd.shortTitle || targetProd.title) : '批量实况')) + (batches.length > 1 ? (' #' + (bIdx + 1)) : (' · ' + batchSlides.length + '张')));
            var quickRefs = {
              profileId: targetPid,
              contentType: 'note',
              noteType: 'organic',
              isReplicateModal: true,
              allowCarrierSwitch: false,
              preserveCaseCopy: true,
              skipPlanning: true,
              enableLivePhoto: true,
              livePhotoMode: 'ai',
              replicateOutputMode: 'live',
              liveReplicateEditMode: liveEditMode,
              replicateSlides: batchSlides.map(function (lv) {
                return { image: lv.image || '', video: lv.video || '', pvtZip: lv.pvtZip || '', isLive: true, selected: true };
              }),
              selectedBaseImages: liveEditMode === 'product_only' && prodImgs.length ? prodImgs : undefined,
              sceneImageId: liveEditMode === 'bg_only' ? targetSceneId : undefined,
              handImageId: liveEditMode === 'hand_only' ? targetHandId : undefined,
              jimengVideoModel: effVm,
              jimengVideoResolution: effVr,
              enableUnlimited: true,
              aspectRatio: '3:4',
              customTitle: baseTit,
            };
            return api('/tasks', {
              method: 'POST',
              body: { command: 'generate_image', prompt: cmdText, contextRefs: quickRefs },
            }).then(function (createdTask) {
              return api('/tasks/' + encodeURIComponent(createdTask.taskId) + '/run', { method: 'POST' });
            });
          })).then(function () {
            ui.apCommandSending = false;
            ui.apCommandText = '';
            ui.dashFeedExpanded = true;
            showToast('✓ 已提交后台批量生成 ' + selLivesList.length + ' 张 Live，可在下方动态查看进度');
            loadState();
          }).catch(function (err) {
            ui.apCommandSending = false;
            showToast('生成提交失败：' + (err && err.message ? err.message : String(err)));
            render();
          });
          return;
        }
        var cleanCmdText = cmdText.replace(/^\/+/, '').trim();
        if (!cleanCmdText) { showToast('请输入运营指令，或点左下角 + 快捷造 Live'); return; }
        ui.apCommandSending = true;
        render();
        api('/autopilot/command', { method: 'POST', body: { command: cleanCmdText, modelKey: dcNow.llmModelKey || '' } }).then(function (res) {
          ui.apCommandSending = false;
          ui.apCommandText = '';
          ui.dashComp.cmdFilled = false;
          showToast((res && res.summary) || '指令已执行');
          loadState();
        }).catch(function (err) {
          ui.apCommandSending = false;
          showToast('执行失败：' + (err && err.message ? err.message : String(err)));
          render();
        });
        return;
      }
      if ((ui.dashComp.plusOpen || ui.dashComp.swapSlot || ui.dashComp.modeMenuOpen || ui.dashComp.modelMenuOpen) && !t.closest('#eaApCommandBar')) {
        ui.dashComp.plusOpen = false;
        ui.dashComp.swapSlot = '';
        ui.dashComp.modeMenuOpen = false;
        ui.dashComp.modelMenuOpen = false;
        render();
      }
      var stripScrollBtn = t.closest('[data-strip-scroll]');
      if (stripScrollBtn) {
        var parts = String(stripScrollBtn.dataset.stripScroll || '').split(':');
        var trackEl = parts[0] ? root.querySelector('#' + parts[0]) : null;
        var sDir = Number(parts[1] || 1);
        if (trackEl) {
          var sStep = Math.max(180, Math.round(((trackEl.clientWidth + 10) / 7) * 3));
          trackEl.scrollBy({ left: sDir * sStep, behavior: 'smooth' });
        }
        return;
      }
      if (t.closest('#eaToggleCaseAddBarBtn')) {
        ui.caseAddOpen = !ui.caseAddOpen;
        render();
        if (ui.caseAddOpen) {
          var ciEl = root.querySelector('#eaCaseUrlInput');
          if (ciEl) ciEl.focus();
        }
        return;
      }
      if (t.closest('#eaCloseCaseAddBarBtn')) {
        ui.caseAddOpen = false;
        ui.caseImportInput = '';
        render();
        return;
      }
      if (t.closest('#eaToggleAllCasesBtn')) {
        ui.casesExpanded = !ui.casesExpanded;
        render();
        return;
      }
      var zenScrollBtn = t.closest('[data-zen-scroll]');
      if (zenScrollBtn) {
        var dir = Number(zenScrollBtn.dataset.zenScroll || 1);
        var track = root.querySelector('#eaZenThumbsTrack');
        if (track) {
          var step = Math.max(180, Math.round(((track.clientWidth + 10) / 7) * 3));
          track.scrollBy({ left: dir * step, behavior: 'smooth' });
        }
        return;
      }
      if (t.closest('#eaDashDailyPackQrBtn')) {
        ui.dailyPackQrModal = { loading: true, data: null, error: '' };
        render();
        api('/mobile/daily-pack/qr').then(function (data) {
          ui.dailyPackQrModal = { loading: false, data: data, error: '' };
          render();
        }).catch(function (err) {
          ui.dailyPackQrModal = { loading: false, data: null, error: err && err.message ? err.message : String(err) };
          render();
        });
        return;
      }
      if (t.closest('#eaCloseDailyPackQrBtn') || t.id === 'eaDailyPackQrBackdrop') {
        ui.dailyPackQrModal = null;
        render();
        return;
      }
      if (t.closest('#eaDashSyncBtn')) {
        openTaskModal({
          command: 'fetch_metrics',
          heading: '同步数据',
          badge: '全渠道图文取数',
          prompt: '同步' + channelText('与') + '已发图文的曝光、点击与出单数据',
          contextRefs: { contentType: 'note' },
        });
        return;
      }
      if (t.closest('#eaDashBatchPublishBtn')) {
        var dPub = ui.data || {};
        var planItems = (dPub.dailyPlan && Array.isArray(dPub.dailyPlan.items)) ? dPub.dailyPlan.items : [];
        var staticItems = planItems.filter(function (it) { return it && !it.hasLivePhoto && it.queueId; });
        var staticQIds = staticItems.map(function (it) { return it.queueId; });
        if (!staticQIds.length) { showToast('今日批次暂无可电脑端发布的静态图文'); return; }
        var firstPlat = staticItems[0].channel === 'douyin_pc' ? 'douyin' : 'xhs';
        openTaskModal({
          command: 'publish_product',
          heading: '发布今日图文',
          badge: '人工核对后执行 · ' + staticQIds.length + ' 篇',
          prompt: '按 15~45s 随机间隔发布今日批次中的 ' + staticQIds.length + ' 篇图文',
          contextRefs: { queueIds: staticQIds, contentType: 'note', publishPlatform: firstPlat },
        });
        return;
      }
      if (t.closest('#eaDashBatchPhotosBtn')) {
        var dCur = ui.data || {};
        var checkedPendingQ = (dCur.queue || []).filter(function (q) {
          return q && q.checked !== false && q.publishStatus !== 'published' && q.publishStatus !== 'pending_claim' && (q.contentType === 'note' || Boolean(q.noteId));
        });
        var isLiveOrVideoQ = function (q) {
          var nid = q && (q.noteId || q.productId);
          var nObj = nid ? getNote(nid) : null;
          return Boolean(q.hasLivePhoto || (nObj && (nObj.hasLivePhoto || nObj.paradigm === '主图视频笔记' || (Array.isArray(nObj.liveMedia) && nObj.liveMedia.some(function (m) { return m && m.video; })))));
        };
        var liveOrVideoQ = checkedPendingQ.filter(isLiveOrVideoQ);
        var targetHomeQ = (liveOrVideoQ.length > 0 ? liveOrVideoQ : checkedPendingQ).slice(0, 9);
        var livePendingNoteIds = targetHomeQ.filter(isLiveOrVideoQ).map(function (q) { return q.noteId || q.productId; }).filter(Boolean);
        if (!livePendingNoteIds.length) { showToast('当前暂无待发实况/视频笔记'); return; }
        ui.dashBatchPhotosImporting = true;
        render();
        showToast('正在将 ' + livePendingNoteIds.length + ' 篇待发笔记导入 Mac 照片 App…');
        (function runNext(idx, okCnt) {
          if (idx >= livePendingNoteIds.length) {
            ui.dashBatchPhotosImporting = false;
            showToast('已完成 ' + okCnt + '/' + livePendingNoteIds.length + ' 篇入相册，iPhone 相册自动同步中');
            loadState();
            return;
          }
          api('/notes/' + encodeURIComponent(livePendingNoteIds[idx]) + '/import-photos', { method: 'POST', body: {} })
            .then(function () { runNext(idx + 1, okCnt + 1); })
            .catch(function () { runNext(idx + 1, okCnt); });
        })(0, 0);
        return;
      }
      var chkQueueBtn = t.closest('[data-chk-queue-btn]');
      if (chkQueueBtn && ui.data && Array.isArray(ui.data.queue)) {
        e.stopPropagation();
        var cqId = chkQueueBtn.dataset.chkQueueBtn;
        var cqItem = ui.data.queue.find(function (q) { return q && q.id === cqId; });
        if (cqItem) {
          var nextCq = !cqItem.checked;
          cqItem.checked = nextCq;
          render();
          api('/queue/' + encodeURIComponent(cqId), { method: 'PATCH', body: { checked: nextCq } }).catch(function () { loadState(); });
        }
        return;
      }
      var wallPageBtn = t.closest('[data-wall-page]');
      if (wallPageBtn) {
        var wpParts = String(wallPageBtn.dataset.wallPage || '').split(':');
        if (wpParts.length === 2) {
          ui.wallPages = ui.wallPages || { media: 1, products: 1, cases: 1 };
          ui.wallPages[wpParts[0]] = Math.max(1, Number(wpParts[1]) || 1);
          render();
          try { window.scrollTo({ top: 0, behavior: 'smooth' }); } catch (_) {}
        }
        return;
      }

      var mediaFilterBtn = t.closest('[data-media-filter]');
      if (mediaFilterBtn) {
        ui.mediaTypeFilter = mediaFilterBtn.dataset.mediaFilter || 'all';
        if (ui.mediaTypeFilter === 'all') ui.mediaRsiFilter = 'all';
        if (ui.wallPages) ui.wallPages.media = 1;
        render();
        return;
      }
      if (t.closest('#eaMediaClearSelBtn')) {
        ui.mediaSelectedIds = {};
        ui.mediaDockMoreOpen = false;
        render();
        return;
      }
      if (t.closest('#eaMediaDockMoreBtn')) {
        e.stopPropagation();
        ui.mediaDockMoreOpen = !ui.mediaDockMoreOpen;
        render();
        return;
      }
      if (t.closest('#eaMediaSearchToggleBtn')) {
        ui.mediaSearchOpen = true;
        render();
        var sInp = container.querySelector('#eaMediaSearchInput');
        if (sInp) sInp.focus();
        return;
      }
      if (t.closest('#eaHeroMakeLiveBtn')) {
        var dNow = ui.data || {};
        var firstLiveCase = (dNow.viralRefs || []).find(function (vr) {
          return vr && (vr.hasLivePhoto || (Array.isArray(vr.liveMedia) && vr.liveMedia.some(function (m) { return m && m.video; })));
        }) || (dNow.viralRefs || [])[0];
        var firstProf = (dNow.baseProfiles || [])[0];
        if (firstLiveCase) {
          openTaskModal({
            command: 'generate_image',
            heading: '造 Live',
            profileId: firstProf ? firstProf.id : '',
            viralRefId: firstLiveCase.id,
            contextRefs: { contentType: 'note', viralRefId: firstLiveCase.id, enableLivePhoto: true, livePhotoMode: 'ai' },
          });
        } else if (firstProf) {
          openTaskModal({
            command: 'generate_image',
            heading: '造 Live',
            profileId: firstProf.id,
            contextRefs: { contentType: 'note', enableLivePhoto: true, livePhotoMode: 'ai' },
          });
        } else {
          ui.assetsSubTab = 'products';
          render();
        }
        return;
      }
      var mediaRsiBtn = t.closest('[data-media-rsi-filter]');
      if (mediaRsiBtn) {
        ui.mediaRsiFilter = mediaRsiBtn.dataset.mediaRsiFilter || 'all';
        if (ui.wallPages) ui.wallPages.media = 1;
        render();
        return;
      }
      var quickAssembleBtn = t.closest('[data-quick-assemble-media]');
      if (quickAssembleBtn || t.closest('#eaMediaAssembleNoteBtn')) {
        if (quickAssembleBtn) e.stopPropagation();
        var asmIds = quickAssembleBtn
          ? [quickAssembleBtn.dataset.quickAssembleMedia]
          : Object.keys(ui.mediaSelectedIds || {}).filter(function (k) { return Boolean(ui.mediaSelectedIds[k]); });
        if (asmIds.length === 0) { showToast('请先勾选至少 1 个素材'); return; }
        var asmPidEl = container.querySelector('#eaMediaAssembleProfileSel');
        var asmPid = (asmPidEl && asmPidEl.value) || ui.mediaAssembleProfileId || '';
        ui.mediaAssembling = true;
        render();
        api('/media-assets/assemble-note', { method: 'POST', body: { ids: asmIds, profileId: asmPid } }).then(function (res) {
          ui.mediaAssembling = false;
          ui.mediaSelectedIds = {};
          showToast('已 0 积分组装图文并推入发布台');
          return loadState().then(function () {
            if (res && res.note && res.note.id) {
              openNoteDetail(res.note.id);
            }
          });
        }).catch(function (err) {
          ui.mediaAssembling = false;
          showToast('组图文失败：' + (err && err.message ? err.message : String(err)));
          render();
        });
        return;
      }
      if (t.closest('#eaMediaStitchVideoBtn')) {
        var stIds = Object.keys(ui.mediaSelectedIds || {}).filter(function (k) { return Boolean(ui.mediaSelectedIds[k]); });
        if (stIds.length < 2) { showToast('请至少勾选 2 条实况/视频素材'); return; }
        var stPidEl = container.querySelector('#eaMediaAssembleProfileSel');
        var stPid = (stPidEl && stPidEl.value) || ui.mediaAssembleProfileId || '';
        ui.mediaAssembling = true;
        render();
        showToast('正在 0 积分本地拼接实况视频…');
        api('/media-assets/stitch-video', { method: 'POST', body: { ids: stIds, profileId: stPid, setAsMainVideo: Boolean(stPid) } }).then(function (res) {
          ui.mediaAssembling = false;
          ui.mediaSelectedIds = {};
          showToast('已拼接 ' + (res && res.clipCount || stIds.length) + ' 段实况（' + (res && res.durationSec || 0) + 's）' + (res && res.setAsMainVideo ? '并设为产品主图视频' : ''));
          loadState();
        }).catch(function (err) {
          ui.mediaAssembling = false;
          showToast('拼视频失败：' + (err && err.message ? err.message : String(err)));
          render();
        });
        return;
      }
      if (t.closest('#eaMediaApplyProductBtn')) {
        var apIds = Object.keys(ui.mediaSelectedIds || {}).filter(function (k) { return Boolean(ui.mediaSelectedIds[k]); });
        if (apIds.length === 0) { showToast('请先勾选至少 1 个素材'); return; }
        var apPidEl = container.querySelector('#eaMediaAssembleProfileSel');
        var apPid = (apPidEl && apPidEl.value) || ui.mediaAssembleProfileId || '';
        ui.mediaAssembling = true;
        render();
        api('/media-assets/apply-to-product', { method: 'POST', body: { ids: apIds, profileId: apPid, includeMainVideo: true } }).then(function (res) {
          ui.mediaAssembling = false;
          ui.mediaSelectedIds = {};
          showToast('已 0 积分装入「' + (res && res.profileTitle || '产品') + '」主图（' + ((res && res.addedImages && res.addedImages.length) || 0) + ' 张）');
          return loadState().then(function () {
            if (res && res.profileId) openProductDetail(res.profileId);
          });
        }).catch(function (err) {
          ui.mediaAssembling = false;
          showToast('装主图失败：' + (err && err.message ? err.message : String(err)));
          render();
        });
        return;
      }
      var mediaToggleSelBtn = t.closest('[data-media-toggle-sel]');
      if (mediaToggleSelBtn) {
        e.stopPropagation();
        var mSelId = mediaToggleSelBtn.dataset.mediaToggleSel;
        ui.mediaSelectedIds = ui.mediaSelectedIds || {};
        if (ui.mediaSelectedIds[mSelId]) delete ui.mediaSelectedIds[mSelId];
        else ui.mediaSelectedIds[mSelId] = true;
        render();
        return;
      }
      if (t.closest('#eaMediaImportBtn')) {
        var miEl = container.querySelector('#eaMediaImportInput');
        if (miEl) miEl.click();
        return;
      }
      if (t.closest('#eaMediaSelectAllBtn')) {
        var allMa = (ui.data && Array.isArray(ui.data.mediaAssets)) ? ui.data.mediaAssets : [];
        var mf = ui.mediaTypeFilter || 'all';
        var mq = String(ui.mediaSearch || '').trim().toLowerCase();
        var visMa = allMa.filter(function (it) {
          if (!it) return false;
          if (mf !== 'all' && it.mediaType !== mf) return false;
          if (mq) {
            var pL = it.baseProfileId ? getProfile(it.baseProfileId) : null;
            var blobStr = [it.title || '', it.image || '', it.video || '', (it.tags || []).join(' '), pL ? (pL.shortTitle || pL.title || '') : ''].join(' ').toLowerCase();
            if (!blobStr.includes(mq)) return false;
          }
          return true;
        });
        var curPgSize = [8, 16, 32, 128].indexOf(Number(ui.wallPageSize)) >= 0 ? Number(ui.wallPageSize) : 8;
        var curTotPg = Math.max(1, Math.ceil(visMa.length / curPgSize));
        var curPgNum = Math.min(Math.max(1, Number((ui.wallPages && ui.wallPages.media) || 1)), curTotPg);
        var pageMa = visMa.slice((curPgNum - 1) * curPgSize, curPgNum * curPgSize);
        ui.mediaSelectedIds = ui.mediaSelectedIds || {};
        var allPageSel = pageMa.length > 0 && pageMa.every(function (it) { return Boolean(ui.mediaSelectedIds[it.id]); });
        if (allPageSel) {
          pageMa.forEach(function (it) { delete ui.mediaSelectedIds[it.id]; });
        } else {
          pageMa.forEach(function (it) { ui.mediaSelectedIds[it.id] = true; });
        }
        render();
        return;
      }
      var delMediaBtn = t.closest('[data-del-media]');
      if (delMediaBtn || t.closest('#eaMediaBatchDelBtn')) {
        if (delMediaBtn) e.stopPropagation();
        var delIds = delMediaBtn
          ? [delMediaBtn.dataset.delMedia]
          : Object.keys(ui.mediaSelectedIds || {}).filter(function (k) { return Boolean(ui.mediaSelectedIds[k]); });
        if (delIds.length === 0) { showToast('请先勾选要删除的素材'); return; }
        api('/media-assets/delete', { method: 'POST', body: { ids: delIds } }).then(function () {
          delIds.forEach(function (id) { if (ui.mediaSelectedIds) delete ui.mediaSelectedIds[id]; });
          if (ui.mediaDetailModal && delIds.indexOf(ui.mediaDetailModal.id) >= 0) ui.mediaDetailModal = null;
          showToast('已删除 ' + delIds.length + ' 个素材');
          loadState();
        }).catch(function (err) { showToast('删除失败：' + err.message); });
        return;
      }
      var openNoteQrBtn = t.closest('[data-open-note-qr]');
      if (openNoteQrBtn) {
        e.stopPropagation();
        var cardQrNoteId = String(openNoteQrBtn.dataset.openNoteQr || '').trim();
        if (cardQrNoteId) {
          ui.noteQrModal = { loading: true, data: null, error: '' };
          render();
          api('/notes/' + encodeURIComponent(cardQrNoteId) + '/publish-qr')
            .then(function (data) {
              if (ui.noteQrModal) {
                ui.noteQrModal = { loading: false, data: data, error: '' };
                render();
              }
            })
            .catch(function (err) {
              if (ui.noteQrModal) {
                ui.noteQrModal = { loading: false, data: null, error: '生成发布码失败：' + (err && err.message ? err.message : err) };
                render();
              }
            });
        }
        return;
      }
      if (t.closest('#eaBatchImportPhotosBtn') && !ui.nePhotosImporting) {
        var checkedLiveNotes = (ui.data && Array.isArray(ui.data.queue) ? ui.data.queue : [])
          .filter(function (q) {
            if (!q || !q.checked || q.publishStatus === 'published' || q.publishStatus === 'pending_claim' || !q.noteId) return false;
            var ln = getNote(q.noteId);
            return Boolean(ln && Array.isArray(ln.liveMedia) && ln.liveMedia.some(function (m) { return m && m.video; }));
          });
        if (checkedLiveNotes.length === 0) {
          showToast('请先勾选含实况图的图文');
          return;
        }
        ui.nePhotosImporting = true;
        render();
        (async function () {
          var totalImported = 0;
          for (var bi = 0; bi < checkedLiveNotes.length; bi += 1) {
            try {
              var bRes = await api('/notes/' + encodeURIComponent(checkedLiveNotes[bi].noteId) + '/import-photos', { method: 'POST' });
              totalImported += Number((bRes && bRes.importedCount) || 1);
            } catch (_) {}
          }
          ui.nePhotosImporting = false;
          showToast('已将 ' + totalImported + ' 张实况图导入 Mac 照片 App，将自动同步至 iPhone');
          render();
        })();
        return;
      }
      if (t.closest('#eaNotePublishQrBtn') && ui.neDraft) {
        var qrNoteId = ui.neDraft.id;
        ui.noteQrModal = { loading: true, data: null, error: '' };
        render();
        api('/notes', { method: 'POST', body: ui.neDraft })
          .catch(function () {})
          .then(function () {
            return api('/notes/' + encodeURIComponent(qrNoteId) + '/publish-qr');
          })
          .then(function (data) {
            if (ui.noteQrModal) {
              ui.noteQrModal = { loading: false, data: data, error: '' };
              render();
            }
          })
          .catch(function (err) {
            if (ui.noteQrModal) {
              ui.noteQrModal = { loading: false, data: null, error: '生成发布码失败：' + (err && err.message ? err.message : err) };
              render();
            }
          });
        return;
      }
      if (t.closest('#eaCloseMediaImportModal') || t.closest('#eaCloseMediaImportModalFoot') || t.id === 'eaMediaImportBackdrop') {
        if (ui.mediaImportModal && !ui.mediaImportModal.importing) {
          ui.mediaImportModal = null;
          render();
        }
        return;
      }
      var pickSceneBtn = t.closest('[data-pick-import-scene]');
      if (pickSceneBtn && ui.mediaImportModal && !ui.mediaImportModal.importing) {
        var nextSc = String(pickSceneBtn.dataset.pickImportScene || '').trim();
        ui.mediaImportModal.scene = ui.mediaImportModal.scene === nextSc ? '' : nextSc;
        if (ui.mediaImportModal.scene) ui.mediaImportModal.customScene = '';
        render();
        return;
      }
      var toggleImportOptBtn = t.closest('[data-toggle-import-opt]');
      if (toggleImportOptBtn && ui.mediaImportModal && !ui.mediaImportModal.importing) {
        var optKey = String(toggleImportOptBtn.dataset.toggleImportOpt || '').trim();
        if (optKey === 'assembleCard') {
          ui.mediaImportModal.assembleCard = !ui.mediaImportModal.assembleCard;
          render();
        }
        return;
      }
      if (t.closest('#eaConfirmMediaImportBtn') && ui.mediaImportModal && !ui.mediaImportModal.importing) {
        var mimNow = ui.mediaImportModal;
        var selProfEl = container.querySelector('#eaImportMediaProfile');
        var custScEl = container.querySelector('#eaImportMediaSceneInput');
        var chosenPid = selProfEl ? String(selProfEl.value || '').trim() : String(mimNow.profileId || '').trim();
        var chosenScene = (custScEl ? String(custScEl.value || '').trim() : '') || String(mimNow.scene || '').trim();
        var wantAssembleCard = Boolean(mimNow.assembleCard);
        var wantAssembleNote = wantAssembleCard;
        var batchFiles = Array.isArray(mimNow.files) ? mimNow.files.slice() : [];
        var shootBatchId = 'batch_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
        mimNow.importing = true;
        ui.mediaImporting = true;
        render();
        importMediaFilesBatch(batchFiles, { importMode: 'auto' }).then(async function (items) {
          var importedIds = [];
          for (var ii = 0; ii < items.length; ii += 1) {
            var it = items[ii];
            if (!it || !it.id) continue;
            importedIds.push(it.id);
            var baseTags = Array.isArray(it.tags) ? it.tags.slice() : [];
            if (baseTags.indexOf('实拍') < 0) baseTags.push('实拍');
            if (chosenScene && baseTags.indexOf(chosenScene) < 0) baseTags.push(chosenScene);
            try {
              await api('/media-assets/' + encodeURIComponent(it.id), {
                method: 'PATCH',
                body: {
                  // 勾选「组装商品卡」时，弹窗所选商品仅作克隆源，素材暂不绑定旧商品，待新商品卡生成后自动绑定到新商品卡
                  baseProfileId: wantAssembleCard ? '' : chosenPid,
                  shootBatchId: shootBatchId,
                  sceneTag: chosenScene,
                  tags: baseTags,
                },
              });
            } catch (_) {}
          }
          var liveMergedCount = items.filter(function (x) { return x && x.mediaType === 'live'; }).length;
          var hasImportedVideo = items.some(function (x) { return x && Boolean(x.video); });
          ui.mediaImportModal = null;
          ui.mediaImporting = false;
          showToast('已导入 ' + items.length + ' 个素材' + (liveMergedCount > 0 ? '（含 ' + liveMergedCount + ' 组实况 Live）' : '') + '，后台自动打标中…');
          loadState();

          var createdCardIdPromise = Promise.resolve(chosenPid);
          // 1) 勾选「组装商品卡」：弹窗所选商品仅作为克隆源，导入素材最终全部自动绑定到新建商品卡
          if (wantAssembleCard && importedIds.length > 0) {
            if (hasImportedVideo && dshBridge && dshBridge.canRunAgent()) {
              api('/media-assets/prepare-product-card-task', {
                method: 'POST',
                body: {
                  ids: importedIds,
                  templateProfileId: chosenPid,
                  sceneTag: chosenScene,
                  assembleNoteAfterCard: wantAssembleNote,
                  apiBase: apiBase,
                },
              }).then(function (prep) {
                if (prep && prep.task && prep.agentPrompt) {
                  showToast('已启动主图视频剪辑 Agent，成片后将克隆所选商品组装新商品卡…');
                  dshBridge.launchTaskSession({
                    task: prep.task,
                    command: 'edit_product_video',
                    heading: '主图视频剪辑 · 组装商品卡',
                    badge: prep.videoCount + '段视频 · ' + prep.imageCount + '张图',
                    agentPrompt: prep.agentPrompt,
                    onStateChange: loadState,
                    onNavigateTab: function (targetTab) { ui.page = 'tabs'; ui.tab = targetTab; loadState(); },
                    onOpenProfile: function (pid) { openProductDetail(pid, 'assets'); },
                  }).catch(function (err) {
                    showToast('启动剪辑 Agent 失败：' + (err && err.message ? err.message : String(err)));
                  });
                }
              }).catch(function (err) {
                showToast('准备商品卡剪辑任务失败：' + (err && err.message ? err.message : String(err)));
              });
            } else {
              createdCardIdPromise = api('/media-assets/assemble-product-card', {
                method: 'POST',
                body: { ids: importedIds, templateProfileId: chosenPid },
              }).then(function (cardRes) {
                showToast('已克隆所选商品并组装新商品卡，素材已自动关联');
                var newPid = (cardRes && cardRes.profile && cardRes.profile.id) ? cardRes.profile.id : chosenPid;
                loadState().then(function () {
                  if (newPid) openProductDetail(newPid, 'assets');
                });
                return newPid;
              }).catch(function (err) {
                showToast('组装商品卡失败：' + (err && err.message ? err.message : String(err)));
                return chosenPid;
              });
            }
          }

          // 2) 后台静默调用视觉模型丰富标签；若勾选「组装图文」，打标完后立即用同批素材自动组装实况图文
          (async function () {
            var taggedOk = 0;
            for (var ti = 0; ti < Math.min(12, importedIds.length); ti += 1) {
              try {
                await api('/media-assets/' + encodeURIComponent(importedIds[ti]) + '/ai-tag', { method: 'POST', body: {} });
                taggedOk += 1;
              } catch (_) {}
            }
            if (wantAssembleNote && importedIds.length > 0 && !(wantAssembleCard && hasImportedVideo)) {
              try {
                var targetNotePid = await createdCardIdPromise;
                await api('/media-assets/assemble-note', {
                  method: 'POST',
                  body: { ids: importedIds, profileId: targetNotePid },
                });
                showToast('已用本批实拍素材自动组装图文并加入待发布');
              } catch (asmErr) {
                showToast('自动组装图文失败：' + (asmErr && asmErr.message ? asmErr.message : String(asmErr)));
              }
            }
            if (taggedOk > 0 || wantAssembleNote) loadState();
          }());
        }).catch(function (err) {
          if (ui.mediaImportModal) ui.mediaImportModal.importing = false;
          ui.mediaImporting = false;
          showToast('导入失败：' + (err && err.message ? err.message : String(err)));
          render();
        });
        return;
      }

      if (t.closest('#eaCloseNoteQrModal') || t.id === 'eaNoteQrBackdrop') {
        ui.noteQrModal = null;
        render();
        return;
      }
      var qrImportBtn = t.closest('[data-qr-import-photos]');
      if (qrImportBtn && !ui.nePhotosImporting) {
        var qiNoteId = String(qrImportBtn.dataset.qrImportPhotos || '').trim();
        if (qiNoteId) {
          ui.nePhotosImporting = true;
          render();
          api('/notes/' + encodeURIComponent(qiNoteId) + '/import-photos', { method: 'POST' }).then(function (res) {
            ui.nePhotosImporting = false;
            var alb = (res && res.albumName) || '';
            if (ui.noteQrModal && ui.noteQrModal.data && ui.noteQrModal.data.noteId === qiNoteId) {
              ui.noteQrModal.data.photosAlbumName = alb;
            }
            if (ui.neDraft && ui.neDraft.id === qiNoteId && alb) ui.neDraft.photosAlbumName = alb;
            showToast('已导入 ' + ((res && res.importedCount) || 1) + ' 张实况图到相簿' + (alb ? ('「' + alb + '」') : ''));
            render();
            loadState();
          }).catch(function (err) {
            ui.nePhotosImporting = false;
            showToast('导入相册失败：' + (err && err.message ? err.message : err));
            render();
          });
        }
        return;
      }
      if (t.closest('#eaReassembleNoteBtn') && ui.neDraft && !ui.neReassembling) {
        var reasmNoteId = ui.neDraft.id;
        ui.neReassembling = true;
        render();
        api('/notes/' + encodeURIComponent(reasmNoteId) + '/reassemble', { method: 'POST', body: {} }).then(function (res) {
          ui.neReassembling = false;
          var updated = res && res.note ? res.note : null;
          if (updated && ui.neDraft && ui.neDraft.id === reasmNoteId) {
            ui.neDraft = JSON.parse(JSON.stringify(updated));
            ui.neHeroIdx = 0;
          }
          var imgCnt = (updated && Array.isArray(updated.images)) ? updated.images.length : 0;
          showToast('已重新组装笔记' + (imgCnt ? ('（' + imgCnt + ' 图）') : ''));
          render();
          loadState();
        }).catch(function (err) {
          ui.neReassembling = false;
          showToast('重新组装失败：' + (err && err.message ? err.message : String(err)), true);
          render();
        });
        return;
      }
      if (t.closest('#eaNoteImportPhotosBtn') && ui.neDraft && !ui.nePhotosImporting) {
        ui.nePhotosImporting = true;
        render();
        api('/notes/' + encodeURIComponent(ui.neDraft.id) + '/import-photos', { method: 'POST' }).then(function (res) {
          ui.nePhotosImporting = false;
          var albName = (res && res.albumName) || '';
          if (ui.neDraft && albName) ui.neDraft.photosAlbumName = albName;
          showToast('已导入 ' + (res && res.importedCount ? res.importedCount : 1) + ' 张实况图到 Mac 照片' + (albName ? ('相簿「' + albName + '」') : ''));
          render();
          loadState();
        }).catch(function (err) {
          ui.nePhotosImporting = false;
          showToast('导入相册失败：' + err.message);
          render();
        });
        return;
      }
      var photosSingleMediaBtn = t.closest('[data-photos-single-media]');
      if ((t.closest('#eaMediaImportPhotosBtn') || photosSingleMediaBtn) && !ui.mediaPhotosImporting) {
        var pIds = photosSingleMediaBtn
          ? [photosSingleMediaBtn.dataset.photosSingleMedia]
          : Object.keys(ui.mediaSelectedIds || {}).filter(function (k) { return Boolean(ui.mediaSelectedIds[k]); });
        if (pIds.length === 0) { showToast('请先勾选要导入相册的素材'); return; }
        ui.mediaPhotosImporting = true;
        render();
        api('/media-assets/import-photos', { method: 'POST', body: { ids: pIds } }).then(function (res) {
          ui.mediaPhotosImporting = false;
          if (!photosSingleMediaBtn) ui.mediaSelectedIds = {};
          showToast('已导入 ' + (res && res.importedCount ? res.importedCount : pIds.length) + ' 个素材到 Mac 照片 App');
          render();
        }).catch(function (err) {
          ui.mediaPhotosImporting = false;
          showToast('导入相册失败：' + err.message);
          render();
        });
        return;
      }
      var exportSingleMediaBtn = t.closest('[data-export-single-media]');
      if (t.closest('#eaMediaExportBtn') || exportSingleMediaBtn) {
        var exportIds = exportSingleMediaBtn
          ? [exportSingleMediaBtn.dataset.exportSingleMedia]
          : Object.keys(ui.mediaSelectedIds || {}).filter(function (k) { return Boolean(ui.mediaSelectedIds[k]); });
        if (exportIds.length === 0) { showToast('请先勾选要导出的素材'); return; }
        ui.mediaExporting = true;
        render();
        api('/media-assets/pick-folder', { method: 'POST' }).then(function (pickRes) {
          var folderPath = pickRes && pickRes.path;
          if (!folderPath) {
            ui.mediaExporting = false;
            render();
            return;
          }
          return api('/media-assets/export', {
            method: 'POST',
            body: { ids: exportIds, targetDir: folderPath },
          }).then(function (expRes) {
            ui.mediaExporting = false;
            if (!exportSingleMediaBtn) ui.mediaSelectedIds = {};
            showToast('已导出 ' + (expRes && expRes.exportedFiles ? expRes.exportedFiles.length : exportIds.length) + ' 个文件至 ' + (expRes && expRes.targetDir ? expRes.targetDir : folderPath));
            render();
          });
        }).catch(function (err) {
          ui.mediaExporting = false;
          showToast('导出失败：' + err.message);
          render();
        });
        return;
      }
      var promoteMediaBtn = t.closest('[data-promote-media-case]');
      if (promoteMediaBtn) {
        e.stopPropagation();
        var pmId = promoteMediaBtn.dataset.promoteMediaCase;
        var pmItem = ((ui.data && Array.isArray(ui.data.mediaAssets)) ? ui.data.mediaAssets : []).find(function (x) { return x && x.id === pmId; });
        if (pmItem) {
          var pmPayload = {
            title: String(pmItem.title || pmItem.video || pmItem.image || '实况案例').trim(),
            platform: 'xiaohongshu',
            imageUrl: pmItem.image || '',
            images: pmItem.image ? [pmItem.image] : [],
            hasLivePhoto: Boolean(pmItem.video),
            liveMedia: pmItem.video ? [{ image: pmItem.image || '', video: pmItem.video, pvtZip: pmItem.pvtZip || '', isLive: true }] : [],
            tags: Array.isArray(pmItem.tags) ? pmItem.tags.slice() : [],
            sourceText: String(pmItem.title || '').trim(),
          };
          api('/viral-refs', { method: 'POST', body: pmPayload }).then(function () {
            showToast('✓ 已设为案例，可在首页选作参考 Live');
            loadState();
          }).catch(function (err) {
            showToast('设为案例失败：' + (err && err.message ? err.message : err));
          });
        }
        return;
      }
      var promoteNoteBtn = t.closest('[data-promote-note-case]');
      if (promoteNoteBtn) {
        e.stopPropagation();
        var pnId = promoteNoteBtn.dataset.promoteNoteCase;
        var pnObj = (ui.neDraft && ui.neDraft.id === pnId) ? ui.neDraft : getNote(pnId);
        if (pnObj) {
          var pnImgs = Array.isArray(pnObj.images) ? pnObj.images.filter(Boolean) : [];
          var pnLive = Array.isArray(pnObj.liveMedia) ? pnObj.liveMedia.filter(function (x) { return x && (x.image || x.video); }) : [];
          var pnPayload = {
            title: String(pnObj.title || '实况图文案例').trim(),
            platform: 'xiaohongshu',
            imageUrl: (pnLive[0] && pnLive[0].image) || pnImgs[0] || '',
            images: pnImgs.length ? pnImgs : pnLive.map(function (x) { return x.image; }).filter(Boolean),
            hasLivePhoto: Boolean(pnObj.hasLivePhoto || pnLive.some(function (x) { return x && x.video; })),
            liveMedia: pnLive,
            tags: Array.isArray(pnObj.hashtags) ? pnObj.hashtags.slice() : [],
            sourceText: String(pnObj.body || pnObj.title || '').trim(),
          };
          api('/viral-refs', { method: 'POST', body: pnPayload }).then(function () {
            showToast('✓ 已设为案例，可在首页选作参考 Live');
            loadState();
          }).catch(function (err) {
            showToast('设为案例失败：' + (err && err.message ? err.message : err));
          });
        }
        return;
      }
      var repMediaBtn = t.closest('[data-replicate-media]');
      if (repMediaBtn) {
        e.stopPropagation();
        var repMid = repMediaBtn.dataset.replicateMedia;
        var repMObj = ((ui.data && Array.isArray(ui.data.mediaAssets)) ? ui.data.mediaAssets : []).find(function (x) { return x && x.id === repMid; });
        if (repMObj) {
          ui.mediaDetailModal = null;
          openTaskModal({
            command: 'generate_image',
            heading: '复刻',
            profileId: (repMObj.baseProfileId && getProfile(repMObj.baseProfileId))
              ? repMObj.baseProfileId
              : ((ui.data && ui.data.baseProfiles[0] && ui.data.baseProfiles[0].id) || ''),
            contextRefs: {
              contentType: repMObj.mediaType === 'video' ? 'video' : 'note',
              noteType: 'organic',
              sourceMediaItem: repMObj,
            },
          });
        }
        return;
      }
      var openMediaBtn = t.closest('[data-open-media]');
      if (openMediaBtn) {
        var openMid = openMediaBtn.dataset.openMedia;
        ui.mediaDetailModal = { id: openMid, mediaMode: 'live', tagInput: '' };
        render();
        return;
      }
      if (t.closest('#eaCloseMediaModal') || t.id === 'eaMediaModalBackdrop') {
        ui.mediaDetailModal = null;
        render();
        return;
      }
      var mediaModeBtn = t.closest('[data-media-detail-mode]');
      if (mediaModeBtn && ui.mediaDetailModal) {
        ui.mediaDetailModal.mediaMode = mediaModeBtn.dataset.mediaDetailMode === 'image' ? 'image' : 'live';
        render();
        return;
      }
      var delMediaTagBtn = t.closest('[data-media-del-tag]');
      if (delMediaTagBtn && ui.mediaDetailModal) {
        var rmTag = delMediaTagBtn.dataset.mediaDelTag;
        var curM = ((ui.data && Array.isArray(ui.data.mediaAssets)) ? ui.data.mediaAssets : []).find(function (x) { return x && x.id === ui.mediaDetailModal.id; });
        if (curM) {
          var nextTags = (curM.tags || []).filter(function (x) { return x !== rmTag; });
          api('/media-assets/' + encodeURIComponent(curM.id), { method: 'PATCH', body: { tags: nextTags } }).then(function () {
            curM.tags = nextTags;
            render();
          }).catch(function (err) { showToast(err.message); });
        }
        return;
      }
      if (t.closest('#eaMediaAddTagBtn') && ui.mediaDetailModal) {
        var tagInpEl = container.querySelector('#eaMediaTagInput');
        var rawTag = String((tagInpEl ? tagInpEl.value : ui.mediaDetailModal.tagInput) || '').trim();
        var curM2 = ((ui.data && Array.isArray(ui.data.mediaAssets)) ? ui.data.mediaAssets : []).find(function (x) { return x && x.id === ui.mediaDetailModal.id; });
        if (rawTag && curM2) {
          var addedArr = rawTag.split(/[\s,，、#]+/).map(function (x) { return x.trim(); }).filter(Boolean);
          var mergedTags = (curM2.tags || []).slice();
          addedArr.forEach(function (tg) { if (mergedTags.indexOf(tg) < 0) mergedTags.push(tg); });
          api('/media-assets/' + encodeURIComponent(curM2.id), { method: 'PATCH', body: { tags: mergedTags } }).then(function () {
            curM2.tags = mergedTags;
            if (ui.mediaDetailModal) ui.mediaDetailModal.tagInput = '';
            render();
          }).catch(function (err) { showToast(err.message); });
        }
        return;
      }
      var casePlatBtn = t.closest('[data-case-platform]');
      if (casePlatBtn) {
        ui.casePlatformFilter = casePlatBtn.dataset.casePlatform || 'all';
        render();
        return;
      }
      if (t.closest('#eaDismissCaseAuthBtn')) {
        ui.caseAuthAlert = null;
        render();
        return;
      }
      if ((t.closest('#eaImportCaseBtn') || t.closest('#eaRetryImportCaseBtn')) && !ui.caseImporting) {
        var urlInEl = container.querySelector('#eaCaseUrlInput');
        var rawCaseTxt = String((urlInEl ? urlInEl.value : ui.caseImportInput) || '').trim();
        if (!rawCaseTxt) { showToast('请先粘贴' + (hasPlatform('douyin') ? '抖音或小红书' : '小红书') + '图文分享口令或链接'); return; }
        ui.caseImportInput = rawCaseTxt;
        ui.caseImporting = true;
        ui.caseAuthAlert = null;
        render();
        api('/viral-refs/import-url', { method: 'POST', body: { rawInput: rawCaseTxt } }).then(function (res) {
          ui.caseImporting = false;
          if (res && res.status === 'waiting_auth') {
            ui.caseAuthAlert = {
              platform: res.platform || 'xiaohongshu',
              message: res.message || '未登录或登录超时，请在 Ego Lite 浏览器完成登录后点击重试',
              authScreenshot: res.authScreenshot || '',
            };
            showToast(ui.caseAuthAlert.message);
            render();
            return;
          }
          ui.caseImportInput = '';
          ui.caseAuthAlert = null;
          showToast((res && (res.duplicated || res.updatedExisting) ? '✓ 案例已在库中，已刷新并置顶：' : '✓ 已导入案例：') + ((res && res.viralRef && res.viralRef.title) || '图文案例'));
          loadState();
        }).catch(function (err) {
          ui.caseImporting = false;
          showToast(err.message || '抓取案例失败');
          render();
        });
        return;
      }
      var openCaseBtn = t.closest('[data-open-case]');
      if (openCaseBtn) {
        openCaseDetailModalById(openCaseBtn.dataset.openCase);
        render();
        return;
      }
      var repCaseBtn = t.closest('[data-replicate-case]');
      if (repCaseBtn) {
        var rcVr = getViral(repCaseBtn.dataset.replicateCase);
        if (rcVr) {
          openTaskModal({
            command: 'generate_image',
            heading: '复刻爆款图文',
            badge: rcVr.title,
            prompt: rcVr.deconstructedPrompt || ('复刻爆款图文「' + rcVr.title + '」结构与标签策略，替换为本品卖点'),
            contextRefs: {
              contentType: 'note',
              viralRefId: rcVr.id,
              contentAngle: (rcVr.blueprint && rcVr.blueprint.angleType) || '',
            },
          });
        }
        return;
      }
      var delCaseBtn = t.closest('[data-del-case]');
      if (delCaseBtn) {
        var delCid = delCaseBtn.dataset.delCase;
        api('/viral-refs/' + encodeURIComponent(delCid), { method: 'DELETE' }).then(function () {
          showToast('已删除案例');
          loadState();
        }).catch(function (err) { showToast(err.message); });
        return;
      }
      if (t.closest('#eaPlanTopicsBtn') && !ui.topicPlanning) {
        var planTargetPid = ui.topicProfileFilter || (ui.data && ui.data.baseProfiles[0] && ui.data.baseProfiles[0].id) || '';
        if (!planTargetPid) { showToast('请先在档案中添加商品'); return; }
        ui.topicPlanning = true;
        render();
        var planDirection = String(ui.topicSearch || '').trim();
        api('/profiles/' + encodeURIComponent(planTargetPid) + '/ai-topics', {
          method: 'POST',
          body: { count: 4, carrier: 'note', direction: planDirection },
        }).then(function (res) {
          ui.topicPlanning = false;
          if (!res || res.needsAgentFallback || !res.ok) {
            showToast('默认大模型不可用（不用模板）：' + ((res && res.reason) || '调用失败'));
            render();
            if (dshBridge && dshBridge.canRunAgent() && res && res.agentPrompt) {
              launchWizardAgentFallback({ stage: 'topics', reason: res.reason, agentPrompt: res.agentPrompt });
            }
            return;
          }
          showToast('✓ 已用默认大模型策划 ' + (res.topics ? res.topics.length : 4) + ' 个高人感爆款选题');
          loadState();
        }).catch(function (err) {
          ui.topicPlanning = false;
          showToast(err.message);
          render();
        });
        return;
      }

      var gotoProfTopicsBtn = t.closest('[data-goto-prof-topics]');
      if (gotoProfTopicsBtn) {
        ui.page = 'tabs';
        ui.tab = 'assets';
        ui.assetsSubTab = 'topics';
        ui.topicProfileFilter = gotoProfTopicsBtn.dataset.gotoProfTopics || '';
        render();
        return;
      }
      var genTopicBtn = t.closest('[data-gen-topic-id]');
      if (genTopicBtn) {
        var gtProf = getProfile(genTopicBtn.dataset.genTopicProf);
        var gtScId = genTopicBtn.dataset.genTopicId;
        var gtVarId = genTopicBtn.dataset.genTopicVar || '';
        if (gtProf) {
          var gtScObj = (gtProf.sceneImages || []).find(function (s) { return s && s.id === gtScId; }) || null;
          var gtVars = (gtScObj && Array.isArray(gtScObj.variants)) ? gtScObj.variants : [];
          var gtActV = (gtVarId ? gtVars.find(function (v) { return v.id === gtVarId; }) : null) || gtVars[0] || null;
          var initTopicCt = (gtActV && gtActV.productCard && gtActV.productCard.title && !(gtActV.graphicNote && gtActV.graphicNote.title))
            ? 'card'
            : 'note';
          openTaskModal({
            command: 'generate_image',
            heading: initTopicCt === 'card' ? '生成商品卡' : '生成图文',
            badge: gtProf.shortTitle || gtProf.title,
            profileId: gtProf.id,
            prompt: '',
            contextRefs: { contentType: initTopicCt, sceneId: gtScId, variantId: gtVarId },
          });
        }
        return;
      }
      var delTopicBtn = t.closest('[data-del-topic-id]');
      if (delTopicBtn) {
        var dtProf = getProfile(delTopicBtn.dataset.delTopicProf);
        var dtScId = delTopicBtn.dataset.delTopicId;
        if (dtProf && Array.isArray(dtProf.sceneImages)) {
          var nextProf = JSON.parse(JSON.stringify(dtProf));
          nextProf.sceneImages = nextProf.sceneImages.filter(function (s) { return s && s.id !== dtScId; });
          api('/profiles', { method: 'POST', body: nextProf })
            .then(function () { showToast('已删除该选题'); loadState(); })
            .catch(function (err) { showToast(err.message); });
        }
        return;
      }
      if (t.closest('#eaBackFromTopic')) {
        ui.page = 'tabs';
        ui.tab = 'assets';
        ui.assetsSubTab = 'topics';
        render();
        return;
      }
      var teVarBtn = t.closest('[data-te-var]');
      if (teVarBtn && ui.teDraft) {
        ui.teDraft.activeVariantId = teVarBtn.dataset.teVar;
        render();
        return;
      }
      var teCarrierBtn = t.closest('[data-te-carrier]');
      if (teCarrierBtn && ui.teDraft) {
        ui.teCarrier = teCarrierBtn.dataset.teCarrier;
        render();
        return;
      }
      if (t.closest('#eaTeAddVarBtn') && ui.teDraft && ui.teProfileId && !ui.teAddingVar) {
        ui.teAddingVar = true;
        render();
        api('/profiles/' + encodeURIComponent(ui.teProfileId) + '/scenes/' + encodeURIComponent(ui.teDraft.id) + '/variants', {
          method: 'POST',
          body: {},
        }).then(function () {
          ui.teAddingVar = false;
          return loadState().then(function () {
            var latestProf = getProfile(ui.teProfileId);
            var latestSc = latestProf && Array.isArray(latestProf.sceneImages)
              ? latestProf.sceneImages.find(function (s) { return s && s.id === ui.teDraft.id; })
              : null;
            if (latestSc) {
              ui.teDraft = JSON.parse(JSON.stringify(latestSc));
              if (Array.isArray(ui.teDraft.variants) && ui.teDraft.variants.length > 0) {
                ui.teDraft.activeVariantId = ui.teDraft.variants[ui.teDraft.variants.length - 1].id;
              }
            }
            showToast('✓ 已生成新文案变体');
            render();
          });
        }).catch(function (err) {
          ui.teAddingVar = false;
          showToast(err.message);
          render();
        });
        return;
      }
      if (t.closest('#eaTeRewriteCopyBtn') && ui.teDraft && ui.teProfileId && !ui.teRewriting) {
        ui.teRewriting = true;
        render();
        var rwCt = ui.teCarrier || 'note';
        api('/profiles/' + encodeURIComponent(ui.teProfileId) + '/ai-copy', {
          method: 'POST',
          body: {
            sceneId: ui.teDraft.id,
            topic: ui.teDraft.topic || ui.teDraft.scene || '',
            funnelTier: ui.teDraft.funnelTier || '',
            angleTag: ui.teDraft.angleTag || '',
            painTrigger: ui.teDraft.painTrigger || '',
            conversionHook: ui.teDraft.conversionHook || '',
            sellingPoint: ui.teDraft.sellingPoint || '',
            hookReason: ui.teDraft.kocAngle || ui.teDraft.painPoint || '',
            carrier: rwCt,
          },
        }).then(function (res) {
          ui.teRewriting = false;
          if (!res || res.needsAgentFallback || !res.ok) {
            showToast('默认大模型不可用（不用模板）：' + ((res && res.reason) || '调用失败'));
            render();
            if (dshBridge && dshBridge.canRunAgent() && res && res.agentPrompt) {
              launchWizardAgentFallback({ stage: 'copy', reason: res.reason, agentPrompt: res.agentPrompt });
            }
            return;
          }
          showToast('✓ 已重写' + (rwCt === 'card' ? '商品卡' : rwCt === 'video' ? '视频' : '图文') + '文案并刷新推荐封面');
          return loadState().then(function () {
            var pNew = getProfile(ui.teProfileId);
            var scNew = pNew && (pNew.sceneImages || []).find(function (s) { return s && s.id === ui.teDraft.id; });
            if (scNew) ui.teDraft = JSON.parse(JSON.stringify(scNew));
            render();
          });
        }).catch(function (err) {
          ui.teRewriting = false;
          showToast(err.message);
          render();
        });
        return;
      }
      if (t.closest('#eaSaveTopicBtn') && ui.teDraft && ui.teProfileId) {
        var saveProf = getProfile(ui.teProfileId);
        if (saveProf) {
          var patchedProf = JSON.parse(JSON.stringify(saveProf));
          patchedProf.sceneImages = (patchedProf.sceneImages || []).map(function (s) {
            return (s && s.id === ui.teDraft.id) ? JSON.parse(JSON.stringify(ui.teDraft)) : s;
          });
          api('/profiles', { method: 'POST', body: patchedProf })
            .then(function () { showToast('✓ 已保存选题文案'); loadState(); })
            .catch(function (err) { showToast(err.message); });
        }
        return;
      }
      if (t.closest('#eaGenFromTopicBtn') && ui.teDraft && ui.teProfileId) {
        var genProf = getProfile(ui.teProfileId);
        if (genProf) {
          var teVars = Array.isArray(ui.teDraft.variants) ? ui.teDraft.variants : [];
          var teActV = teVars.find(function (v) { return v.id === ui.teDraft.activeVariantId; }) || teVars[0] || null;
          var teCt = ui.teCarrier || 'card';
          // Auto-save edits before opening generate modal so edits take effect immediately
          var syncedProf = JSON.parse(JSON.stringify(genProf));
          syncedProf.sceneImages = (syncedProf.sceneImages || []).map(function (s) {
            return (s && s.id === ui.teDraft.id) ? JSON.parse(JSON.stringify(ui.teDraft)) : s;
          });
          api('/profiles', { method: 'POST', body: syncedProf }).then(function () { return loadState(); }).finally(function () {
            openTaskModal({
              command: 'generate_image',
              heading: teCt === 'note' ? '生成图文' : (teCt === 'video' ? '生成视频' : '生成商品卡'),
              badge: genProf.shortTitle || genProf.title,
              profileId: genProf.id,
              prompt: '',
              contextRefs: {
                contentType: teCt,
                sceneId: ui.teDraft.id,
                variantId: teActV ? teActV.id : '',
              },
            });
          });
        }
        return;
      }
      var sclKindBtn = t.closest('[data-scl-kind-filter]');
      if (sclKindBtn) {
        ui.sceneLibKindFilter = sclKindBtn.dataset.sclKindFilter || 'all';
        render();
        return;
      }
      var pdpImgRoleBtn = t.closest('[data-pdp-img-role]');
      if (pdpImgRoleBtn && ui.peDraft && ui.peDraft.id) {
        var rFile = pdpImgRoleBtn.dataset.pdpImgFile || '';
        var rVal = pdpImgRoleBtn.dataset.pdpImgRole || '';
        ui.peDraft.imageMeta = ui.peDraft.imageMeta || {};
        var prevMeta = ui.peDraft.imageMeta[rFile] || { role: '', tags: [] };
        var nextRole = prevMeta.role === rVal ? '' : rVal;
        ui.peDraft.imageMeta[rFile] = { role: nextRole, tags: prevMeta.tags || [] };
        render();
        api('/profiles/' + encodeURIComponent(ui.peDraft.id) + '/image-meta', {
          method: 'PATCH',
          body: { filename: rFile, role: nextRole, tags: prevMeta.tags || [] },
        }).then(function () {
          loadState();
        }).catch(function (err) { showToast(err.message); });
        return;
      }
      if (t.closest('#eaVisionIndexBtn') && !ui.visionIndexing) {
        ui.visionIndexing = true;
        render();
        api('/vision/index-assets', {
          method: 'POST',
          body: { profileId: ui.topicProfileFilter || '' },
        }).then(function (res) {
          ui.visionIndexing = false;
          if (res && res.alreadyIndexed) {
            showToast('✓ ' + (res.message || '全店素材均已完成视觉建档'));
            render();
            return;
          }
          if (res && res.needsAgentFallback && res.agentPrompt) {
            if (dshBridge && dshBridge.canRunAgent()) {
              launchWizardAgentFallback({ stage: 'vision', reason: res.reason || 'Agent 批量识图建档', agentPrompt: res.agentPrompt });
              showToast('已派发 Agent 批量识图（' + (res.unindexedCount || 0) + ' 张），完成后自动入库');
            } else {
              showToast(res.reason || '请在 DeepSeek Harness 内点击识图');
            }
            render();
            return;
          }
          showToast('✓ 视觉建档完成');
          loadState();
        }).catch(function (err) {
          ui.visionIndexing = false;
          showToast(err.message);
          render();
        });
        return;
      }
      var topicFromAssetBtn = t.closest('[data-topic-from-asset]');
      if (topicFromAssetBtn && !ui.topicPlanning) {
        var focusFile = String(topicFromAssetBtn.dataset.topicFromAsset || '').trim();
        var targetPid = ui.topicProfileFilter || (ui.data && ui.data.baseProfiles[0] && ui.data.baseProfiles[0].id) || '';
        if (!targetPid) { showToast('请先在档案中添加商品'); return; }
        ui.topicPlanning = true;
        ui.topicFromAssetFile = focusFile;
        render();
        api('/profiles/' + encodeURIComponent(targetPid) + '/ai-topics', {
          method: 'POST',
          body: { count: 3, carrier: 'note', focusCoverImage: focusFile },
        }).then(function (res) {
          ui.topicPlanning = false;
          ui.topicFromAssetFile = '';
          if (!res || res.needsAgentFallback || !res.ok) {
            showToast('默认大模型不可用：' + ((res && res.reason) || '调用失败'));
            render();
            if (dshBridge && dshBridge.canRunAgent() && res && res.agentPrompt) {
              launchWizardAgentFallback({ stage: 'topics', reason: res.reason, agentPrompt: res.agentPrompt });
            }
            return;
          }
          showToast('✓ 已基于该图定向策划 ' + (res.topics ? res.topics.length : 3) + ' 条锁定封面选题');
          ui.assetsSubTab = 'topics';
          loadState();
        }).catch(function (err) {
          ui.topicPlanning = false;
          ui.topicFromAssetFile = '';
          showToast(err.message);
          render();
        });
        return;
      }
      if (t.closest('#eaUploadSceneLibBtn')) {
        var sclInp = container.querySelector('#eaSceneLibUploadInput');
        if (sclInp) sclInp.click();
        return;
      }
      var autoTagSclBtn = t.closest('[data-autotag-scl]');
      if (autoTagSclBtn && !ui.sceneLibTaggingId) {
        var tagId = autoTagSclBtn.dataset.autotagScl;
        ui.sceneLibTaggingId = tagId;
        render();
        api('/scene-library/' + encodeURIComponent(tagId) + '/auto-tag', { method: 'POST', body: {} })
          .then(function () {
            ui.sceneLibTaggingId = '';
            showToast('✓ 已自动更新场景与人群标签');
            loadState();
          })
          .catch(function (err) {
            ui.sceneLibTaggingId = '';
            showToast(err.message);
            render();
          });
        return;
      }
      var delSclBtn = t.closest('[data-del-scl]');
      if (delSclBtn) {
        var delId = delSclBtn.dataset.delScl;
        api('/scene-library/' + encodeURIComponent(delId), { method: 'DELETE' })
          .then(function () {
            showToast('已删除该实拍场景图');
            loadState();
          })
          .catch(function (err) { showToast(err.message); });
        return;
      }
    }

    function onInput(e) {
      var t = e.target;
      if (ui.cfgDraft) {
        if (t.id === 'eaCfgCopyPromptInput') {
          var pKey = ui.cfgDraft.promptTab || 'liveNoteCopy';
          if (!ui.cfgDraft.copyPrompts) ui.cfgDraft.copyPrompts = {};
          ui.cfgDraft.copyPrompts[pKey] = String(t.value || '');
          var cntEl = container.querySelector('#eaCfgCopyPromptCount');
          if (cntEl) cntEl.textContent = String(t.value || '').length + ' / 2000';
          return;
        }
        if (t.id === 'eaCfgBrandTitle') { ui.cfgDraft.uiConfig.brandTitle = t.value; return; }
        if (t.id === 'eaQCards') { ui.cfgDraft.quota.dailyCardLimit = Number(t.value) || 3; return; }
        if (t.id === 'eaQCleanDays') { ui.cfgDraft.quota.cleanDays = Number(t.value) || 7; return; }
        if (t.id === 'eaQPubLimit') { ui.cfgDraft.quota.dailyPublishLimit = Number(t.value) || 20; return; }
        if (t.id === 'eaQDelistLimit') { ui.cfgDraft.quota.dailyDelistLimit = Number(t.value) || 20; return; }
        if (t.dataset && t.dataset.cfgNavL1) {
          var l1Key = t.dataset.cfgNavL1;
          var l1Hit = (ui.cfgDraft.uiConfig.navTabs || []).find(function (x) { return x && x.key === l1Key; });
          if (l1Hit) l1Hit.label = t.value;
          return;
        }
        if (t.dataset && t.dataset.cfgNavL2) {
          var segs = String(t.dataset.cfgNavL2).split(':');
          var l2Arr = ui.cfgDraft.uiConfig.subNavs && ui.cfgDraft.uiConfig.subNavs[segs[0]];
          var l2Hit = Array.isArray(l2Arr) ? l2Arr.find(function (x) { return x && x.key === segs[1]; }) : null;
          if (l2Hit) l2Hit.label = t.value;
          return;
        }
      }
      if (t.id === 'eaRaceSearch') { ui.raceSearch = t.value; render(); container.querySelector('#eaRaceSearch').focus(); return; }
      if (t.id === 'eaProdSearch') { ui.prodSearch = t.value; if (ui.wallPages) ui.wallPages.products = 1; render(); container.querySelector('#eaProdSearch').focus(); return; }
      if (t.id === 'eaMediaSearchInput') { ui.mediaSearch = t.value; if (ui.wallPages) ui.wallPages.media = 1; render(); var msEl = container.querySelector('#eaMediaSearchInput'); if (msEl) { msEl.focus(); try { msEl.setSelectionRange(msEl.value.length, msEl.value.length); } catch (_) {} } return; }
      if (t.id === 'eaApCommandInput') {
        var prevTxt = String(ui.apCommandText || '');
        var nextTxt = String(t.value || '');
        ui.apCommandText = nextTxt;
        if (!nextTxt.trim()) ui.dashComp.cmdFilled = false;
        var isLiveNow = ui.dashComp && (ui.dashComp.mode !== 'auto' || (Array.isArray(ui.dashComp.refLives) && ui.dashComp.refLives.length > 0));
        t.style.height = 'auto';
        t.style.height = Math.min(140, Math.max(isLiveNow ? 24 : 46, t.scrollHeight)) + 'px';
        if (nextTxt.trim().startsWith('/') || (ui.dashComp.cmdFilled && nextTxt.trim())) t.classList.add('is-cmd');
        else t.classList.remove('is-cmd');
        var hadTrigger = (!ui.dashComp.cmdFilled && prevTxt.startsWith('/')) || /@[^\s@]*$/.test(prevTxt);
        var hasTrigger = (!ui.dashComp.cmdFilled && nextTxt.startsWith('/')) || /@[^\s@]*$/.test(nextTxt);
        var sendBtnNow = container.querySelector('#eaApCommandSendBtn');
        if (sendBtnNow) {
          if (nextTxt.trim() || isLiveNow) sendBtnNow.classList.add('ready');
          else sendBtnNow.classList.remove('ready');
        }
        if (hadTrigger || hasTrigger) {
          var selPos = t.selectionStart;
          render();
          var refoc = container.querySelector('#eaApCommandInput');
          if (refoc) {
            refoc.focus();
            try { refoc.setSelectionRange(selPos, selPos); } catch (_) {}
          }
        }
        return;
      }
      if (t.id === 'eaMediaAssembleProfileSel') { ui.mediaAssembleProfileId = t.value; return; }
      if (t.id === 'eaMediaTagInput' && ui.mediaDetailModal) { ui.mediaDetailModal.tagInput = t.value; return; }
      if (t.id === 'eaWizSlideSpecInput' && ui.taskModal) {
        var specIdx = Math.max(0, Number(t.dataset.wizSpecIdx || ui.taskModal.wizPreviewIdx || 0));
        ui.taskModal.wizSlideSpecs = Array.isArray(ui.taskModal.wizSlideSpecs) ? ui.taskModal.wizSlideSpecs : [];
        ui.taskModal.wizSlideSpecs[specIdx] = t.value;
        return;
      }
      if (t.id === 'eaCaseUrlInput') {
        ui.caseImportInput = t.value;
        return;
      }
      if (t.id === 'eaSceneLibSearch') {
        ui.sceneLibSearch = t.value;
        render();
        var slSearch = container.querySelector('#eaSceneLibSearch');
        if (slSearch) slSearch.focus();
        return;
      }
      if (t.id === 'eaTopicSearch') {
        ui.topicSearch = t.value;
        render();
        var tpSearch = container.querySelector('#eaTopicSearch');
        if (tpSearch) tpSearch.focus();
        return;
      }
      if (ui.teDraft) {
        if (t.id === 'eaTeTopic') { ui.teDraft.topic = t.value; return; }
        if (t.id === 'eaTeSellingPoint') { ui.teDraft.sellingPoint = t.value; return; }
        if (t.id === 'eaTeKocAngle') { ui.teDraft.kocAngle = t.value; return; }
        if (t.dataset && (t.dataset.teField || t.dataset.teFabeSlot !== undefined)) {
          var teVarsIn = Array.isArray(ui.teDraft.variants) ? ui.teDraft.variants : [];
          var teActIn = teVarsIn.find(function (v) { return v.id === ui.teDraft.activeVariantId; }) || teVarsIn[0];
          if (teActIn) {
            if (t.dataset.teFabeSlot !== undefined) {
              var slotIdx = Number(t.dataset.teFabeSlot);
              teActIn.productCard = teActIn.productCard || { title: '', fabeSlides: [] };
              if (teActIn.productCard.fabeSlides && teActIn.productCard.fabeSlides[slotIdx]) {
                teActIn.productCard.fabeSlides[slotIdx].lines = String(t.value || '').split('\n').map(function (s) { return s.trim(); }).filter(Boolean);
              }
              return;
            }
            var tf = t.dataset.teField;
            if (tf === 'cardTitle') {
              teActIn.productCard = teActIn.productCard || { title: '', fabeSlides: [] };
              teActIn.productCard.title = t.value;
            } else if (tf === 'noteTitle' || tf === 'noteCover' || tf === 'noteBody' || tf === 'noteTags') {
              teActIn.graphicNote = teActIn.graphicNote || { title: '', coverLines: [], body: '', hashtags: [] };
              if (tf === 'noteTitle') teActIn.graphicNote.title = t.value;
              else if (tf === 'noteCover') teActIn.graphicNote.coverLines = String(t.value || '').split('\n').map(function (s) { return s.trim(); }).filter(Boolean).slice(0, 2);
              else if (tf === 'noteBody') teActIn.graphicNote.body = t.value;
              else if (tf === 'noteTags') teActIn.graphicNote.hashtags = String(t.value || '').split(/[\s,，、#]+/).map(function (s) { return s.trim(); }).filter(Boolean).slice(0, 12);
            } else if (tf === 'videoTitle' || tf === 'videoCover' || tf === 'videoScript' || tf === 'videoTags') {
              teActIn.shortVideo = teActIn.shortVideo || { title: '', coverLines: [], script: '', hashtags: [] };
              if (tf === 'videoTitle') teActIn.shortVideo.title = t.value;
              else if (tf === 'videoCover') teActIn.shortVideo.coverLines = String(t.value || '').split('\n').map(function (s) { return s.trim(); }).filter(Boolean).slice(0, 2);
              else if (tf === 'videoScript') { teActIn.shortVideo.script = t.value; teActIn.shortVideo.body = t.value; }
              else if (tf === 'videoTags') teActIn.shortVideo.hashtags = String(t.value || '').split(/[\s,，、#]+/).map(function (s) { return s.trim(); }).filter(Boolean).slice(0, 12);
            }
          }
          return;
        }
      }
      if (t.id === 'eaCopyProductInput') { ui.copyProductInput = t.value; return; }
      if (t.id === 'eaCopyPointsInput') { ui.copyPointsInput = t.value; return; }
      if (ui.taskModal && !ui.taskModal.task) {
        if (t.id === 'eaWizDirectionInput') { ui.taskModal.wizDirection = t.value; return; }
        if (t.id === 'eaWizCustomTopicInput') {
          ui.taskModal.wizCustomTopic = t.value;
          if (t.value.trim()) ui.taskModal.wizSelectedTopic = null;
          var nextBtn = container.querySelector('#eaWizNextToCopyBtn');
          if (nextBtn) nextBtn.disabled = !t.value.trim() && !(ui.taskModal.wizSelectedTopic && ui.taskModal.wizSelectedTopic.topic);
          return;
        }
        if (t.id === 'eaWizCopyTitle') {
          ui.taskModal.wizCopy = ui.taskModal.wizCopy || {};
          ui.taskModal.wizCopy.title = t.value;
          var wizCntEl = container.querySelector('#eaWizTitleCount');
          if (wizCntEl) {
            wizCntEl.textContent = String(t.value.length) + '/20';
            wizCntEl.className = 'ea-ai-char-cnt' + (t.value.length > 20 ? ' over' : '');
          }
          var nextM = container.querySelector('#eaWizNextToMediaBtn');
          if (nextM) nextM.disabled = !t.value.trim();
          return;
        }
        if (t.id === 'eaWizCopyCover') {
          ui.taskModal.wizCopy = ui.taskModal.wizCopy || {};
          ui.taskModal.wizCopy.coverLinesText = t.value;
          var ovEl = container.querySelector('#eaWizPvOverlay');
          if (ovEl && Number(ui.taskModal.wizPreviewIdx || 0) === 0) {
            var ovLines = String(t.value || '').split('\n').map(function (s) { return s.trim(); }).filter(Boolean).slice(0, 2);
            var ovSt = (ui.taskModal.wizCopy && ui.taskModal.wizCopy.coverStyle)
              || (ui.taskModal.contextRefs && ui.taskModal.contextRefs.coverStyle)
              || 'xhs_note';
            ovEl.className = 'ea-pv-overlay ' + ovSt;
            if (ovSt !== 'clean' && (ovLines.length > 0 || ovSt === 'scrapbook')) {
              ovEl.style.display = '';
              ovEl.innerHTML = ovSt === 'scrapbook'
                ? ('<div class="ea-pv-sb-hl">' + esc(ovLines[0] || ui.taskModal.wizCopy.title || '真实实拍上手') + '</div>'
                  + '<div class="ea-pv-sb-banner">' + esc(ovLines[1] || '手账整套实拍感受') + '</div>')
                : (ovSt === 'douyin_pill'
                  ? ('<div class="ea-pv-overlay-pill">' + esc(ovLines.join(' ')) + '</div>')
                  : (ovSt === 'douyin_punch'
                    ? ovLines.map(function (ln) { return '<div class="ea-pv-overlay-punch">' + esc(ln) + '</div>'; }).join('')
                    : ('<div class="ea-pv-overlay-main">' + esc(ovLines[0]) + '</div>'
                      + (ovLines[1] ? '<div class="ea-pv-overlay-sub">' + esc(ovLines[1]) + '</div>' : ''))));
            } else {
              ovEl.style.display = 'none';
            }
          }
          return;
        }
        if (t.dataset && t.dataset.wizFabeIdx != null) {
          var fIdx = Number(t.dataset.wizFabeIdx);
          if (Number.isFinite(fIdx) && fIdx >= 0) {
            ui.taskModal.wizCopy = ui.taskModal.wizCopy || {};
            var fList = Array.isArray(ui.taskModal.wizCopy.fabeSlides) ? ui.taskModal.wizCopy.fabeSlides.slice() : [];
            while (fList.length <= fIdx) fList.push({ slot: fList.length + 1, lines: [] });
            var parsedFabeLines = String(t.value || '').split(/[\n/／]+/).map(function (s) { return s.trim(); }).filter(Boolean).slice(0, 2);
            fList[fIdx] = Object.assign({}, fList[fIdx], { slot: fIdx + 1, lines: parsedFabeLines });
            ui.taskModal.wizCopy.fabeSlides = fList;
            if (fIdx === 0) ui.taskModal.wizCopy.coverLinesText = parsedFabeLines.join('\n');
          }
          return;
        }
        if (t.id === 'eaWizCopyBody') { ui.taskModal.wizCopy = ui.taskModal.wizCopy || {}; ui.taskModal.wizCopy.body = t.value; return; }
        if (t.id === 'eaWizCopyScript') { ui.taskModal.wizCopy = ui.taskModal.wizCopy || {}; ui.taskModal.wizCopy.script = t.value; return; }
        if (t.id === 'eaWizCopyTags') { ui.taskModal.wizCopy = ui.taskModal.wizCopy || {}; ui.taskModal.wizCopy.hashtagsText = t.value; return; }
        if (t.id === 'eaRepSlideCopyInput') {
          var rCopyIdx = Math.max(0, Number(t.dataset.repCopyIdx || ui.taskModal.wizPreviewIdx || 0));
          ui.taskModal.wizCopy = ui.taskModal.wizCopy || {};
          ui.taskModal.wizCopy.slideCopies = Array.isArray(ui.taskModal.wizCopy.slideCopies) ? ui.taskModal.wizCopy.slideCopies.slice() : [];
          ui.taskModal.wizCopy.slideCopies[rCopyIdx] = t.value;
          return;
        }
      }
      if (t.id === 'eaModalTitleInput' && ui.taskModal) {
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        ui.taskModal.contextRefs.customTitle = t.value;
        return;
      }
      if (t.id === 'eaTaskPromptInput' && ui.taskModal) {
        ui.taskModal.prompt = t.value;
        if (ui.taskModal.command === 'generate_image') ui.taskModal.promptEditedByUser = true;
        autoResizeComposer(t);
        return;
      }
      if (t.id === 'eaSyncLimitInput' && ui.taskModal) {
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        var parsedLim = Math.round(Number(t.value));
        ui.taskModal.contextRefs.maxImportPerRun = Number.isFinite(parsedLim) && parsedLim >= 1 && parsedLim <= 10 ? parsedLim : 1;
        return;
      }
      if (t.id === 'eaBotInput') { ui.botQuery = t.value; autoResizeComposer(t); fetchBotContext(); return; }

      if (ui.veDraft) {
        if (t.id === 'eaVeTitle') { ui.veDraft.title = t.value; return; }
        if (t.id === 'eaVeBody') { ui.veDraft.body = t.value; return; }
        if (t.id === 'eaVePrompt') { ui.veDraft.videoPrompt = t.value; return; }
        if (t.id === 'eaVeHashtags') {
          ui.veDraft.hashtags = String(t.value || '')
            .split(/[\s,，、#]+/)
            .map(function (x) { return x.trim(); })
            .filter(Boolean)
            .slice(0, 12);
          return;
        }
      }

      if (ui.caseDetailModal && ui.caseDetailModal.draft) {
        if (t.id === 'eaCaseEditTitle') {
          ui.caseDetailModal.draft.title = t.value;
          ui.caseDetailModal.dirty = true;
          return;
        }
        if (t.id === 'eaCaseEditBody') {
          ui.caseDetailModal.draft.body = t.value;
          ui.caseDetailModal.dirty = true;
          return;
        }
        if (t.id === 'eaCaseEditHashtags') {
          ui.caseDetailModal.draft.hashtagsText = t.value;
          ui.caseDetailModal.dirty = true;
          return;
        }
        if (t.id === 'eaCaseEditPrompt') {
          ui.caseDetailModal.draft.deconstructedPrompt = t.value;
          ui.caseDetailModal.dirty = true;
          return;
        }
      }

      if (ui.neDraft) {
        if (t.id === 'eaNeTitle') {
          ui.neDraft.title = t.value;
          var neCntEl = container.querySelector('#eaNeTitleCount');
          if (neCntEl) {
            neCntEl.textContent = String(t.value.length) + '/20';
            neCntEl.className = 'ea-ai-char-cnt' + (t.value.length > 20 ? ' over' : '');
          }
          return;
        }
        if (t.id === 'eaNeBody') { ui.neDraft.body = t.value; return; }
        if (t.id === 'eaNeHashtags') {
          ui.neDraft.hashtags = String(t.value || '')
            .split(/[\s,，、#]+/)
            .map(function (x) { return x.trim(); })
            .filter(Boolean)
            .slice(0, 12);
          return;
        }
      }

      if (ui.peDraft) {
        if (t.id === 'eaPeTitle') {
          ui.peDraft.title = t.value;
          var cnt = container.querySelector('#eaPeTitleCnt');
          if (cnt) cnt.textContent = t.value.length + '/60';
          return;
        }
        if (t.id === 'eaPeCode') { ui.peDraft.code = t.value; return; }
        if (t.id === 'eaPeMinPrice') { ui.peDraft.minPrice = Number(t.value) || 0; return; }
        if (t.id === 'eaAttrCategory') { ui.peDraft.category = t.value; return; }
        if (t.id === 'eaAttrBrand') { ui.peDraft.brand = t.value; return; }
        if (t.id === 'eaAttrShortTitle') { ui.peDraft.shortTitle = t.value; return; }
        if (t.dataset && t.dataset.attrName) {
          var aName = t.dataset.attrName;
          var found = ui.peDraft.attributes.find(function (a) { return a.name === aName; });
          if (found) found.value = t.value;
          else ui.peDraft.attributes.push({ name: aName, value: t.value });
          return;
        }
        if (t.dataset && t.dataset.sellingIdx !== undefined) {
          var stIdx = Number(t.dataset.sellingIdx);
          ui.peDraft.sellingPoints = Array.isArray(ui.peDraft.sellingPoints) ? ui.peDraft.sellingPoints : [];
          ui.peDraft.sellingPoints[stIdx] = t.value;
          return;
        }
        if (t.dataset && t.dataset.sceneTopicIdx !== undefined) {
          var scTpIdx = Number(t.dataset.sceneTopicIdx);
          if (Array.isArray(ui.peDraft.sceneImages) && ui.peDraft.sceneImages[scTpIdx]) {
            ui.peDraft.sceneImages[scTpIdx].topic = t.value;
          }
          return;
        }
        if (t.dataset && t.dataset.sceneKocIdx !== undefined) {
          var scKocIdx = Number(t.dataset.sceneKocIdx);
          if (Array.isArray(ui.peDraft.sceneImages) && ui.peDraft.sceneImages[scKocIdx]) {
            ui.peDraft.sceneImages[scKocIdx].kocAngle = t.value;
            ui.peDraft.sceneImages[scKocIdx].painPoint = t.value;
          }
          return;
        }
        if (t.dataset && t.dataset.sceneSpIdx !== undefined) {
          var scSpIdx = Number(t.dataset.sceneSpIdx);
          if (Array.isArray(ui.peDraft.sceneImages) && ui.peDraft.sceneImages[scSpIdx]) {
            ui.peDraft.sceneImages[scSpIdx].sellingPoint = t.value;
          }
          return;
        }
        if (t.dataset && t.dataset.sceneTextIdx !== undefined) {
          var scTxtIdx = Number(t.dataset.sceneTextIdx);
          if (Array.isArray(ui.peDraft.sceneImages) && ui.peDraft.sceneImages[scTxtIdx]) {
            ui.peDraft.sceneImages[scTxtIdx].scene = t.value;
          }
          return;
        }
        if (t.dataset && t.dataset.scenePainIdx !== undefined) {
          var scPainIdx = Number(t.dataset.scenePainIdx);
          if (Array.isArray(ui.peDraft.sceneImages) && ui.peDraft.sceneImages[scPainIdx]) {
            ui.peDraft.sceneImages[scPainIdx].painPoint = t.value;
          }
          return;
        }
        if (t.dataset && t.dataset.sceneVisualIdx !== undefined) {
          var scVisIdx = Number(t.dataset.sceneVisualIdx);
          if (Array.isArray(ui.peDraft.sceneImages) && ui.peDraft.sceneImages[scVisIdx]) {
            ui.peDraft.sceneImages[scVisIdx].visualSetting = t.value;
            ui.peDraft.sceneImages[scVisIdx].prompt = '';
          }
          return;
        }
        if (t.dataset && t.dataset.scIdx !== undefined && (t.dataset.scFabeSlot !== undefined || t.dataset.scVarField)) {
          var scEIdx = Number(t.dataset.scIdx);
          var scObjE = Array.isArray(ui.peDraft.sceneImages) ? ui.peDraft.sceneImages[scEIdx] : null;
          if (scObjE && Array.isArray(scObjE.variants)) {
            var actVE = scObjE.variants.find(function (v) { return v.id === scObjE.activeVariantId; }) || scObjE.variants[0];
            if (actVE) {
              if (t.dataset.scFabeSlot !== undefined) {
                var fSlot = Number(t.dataset.scFabeSlot);
                var maxL = fSlot === 0 ? 2 : 3;
                var rawLines = String(t.value || '').split(/\r?\n/).slice(0, maxL);
                if (actVE.productCard && Array.isArray(actVE.productCard.fabeSlides) && actVE.productCard.fabeSlides[fSlot]) {
                  actVE.productCard.fabeSlides[fSlot].lines = rawLines;
                }
              } else {
                var vf = t.dataset.scVarField;
                if (vf === 'cardTitle' && actVE.productCard) actVE.productCard.title = t.value;
                else if (vf === 'noteTitle' && actVE.graphicNote) actVE.graphicNote.title = t.value;
                else if (vf === 'noteCover' && actVE.graphicNote) actVE.graphicNote.coverLines = String(t.value || '').split(/\r?\n/).slice(0, 2);
                else if (vf === 'noteBody' && actVE.graphicNote) actVE.graphicNote.body = t.value;
                else if (vf === 'noteTags' && actVE.graphicNote) {
                  actVE.graphicNote.hashtags = String(t.value || '').split(/[\s,，、#]+/).map(function (x) { return x.trim(); }).filter(Boolean).slice(0, 12);
                } else if (vf === 'videoTitle' && actVE.shortVideo) actVE.shortVideo.title = t.value;
                else if (vf === 'videoCover' && actVE.shortVideo) actVE.shortVideo.coverLines = String(t.value || '').split(/\r?\n/).slice(0, 2);
                else if (vf === 'videoScript' && actVE.shortVideo) actVE.shortVideo.script = t.value;
                else if (vf === 'videoTags' && actVE.shortVideo) {
                  actVE.shortVideo.hashtags = String(t.value || '').split(/[\s,，、#]+/).map(function (x) { return x.trim(); }).filter(Boolean).slice(0, 12);
                }
              }
            }
          }
          return;
        }
        if (t.dataset && t.dataset.spField) {
          var sIdx = Number(t.dataset.spIdx);
          var f = t.dataset.spField;
          if (ui.peDraft.specs[sIdx]) {
            var oldColor = f === 'color' ? String(ui.peDraft.specs[sIdx].color || '').trim() : '';
            ui.peDraft.specs[sIdx][f] = (f === 'price' || f === 'stock') ? Number(t.value) : t.value;
            if (f === 'color') {
              var newColor = String(t.value || '').trim();
              if (oldColor && newColor && oldColor !== newColor && Array.isArray(ui.peDraft.imageSets)) {
                ui.peDraft.imageSets.forEach(function (s) {
                  if (s && s.specImages && s.specImages[oldColor] && !s.specImages[newColor]) {
                    s.specImages[newColor] = s.specImages[oldColor];
                    delete s.specImages[oldColor];
                  }
                });
              }
              hydrateDraftFromSets(ui.peDraft);
            }
          }
          return;
        }
      }
    }

    function onChange(e) {
      var t = e.target;
      if (t.dataset && t.dataset.platformToggle) {
        var pid = t.dataset.platformToggle;
        var want = Boolean(t.checked);
        api('/platforms/' + encodeURIComponent(pid), { method: 'POST', body: { enabled: want } }).then(function (data) {
          ui.platformRows = (data && Array.isArray(data.platforms)) ? data.platforms : ui.platformRows;
          showToast((data && data.label ? data.label : pid) + (want ? '已启用' : '已停用（数据保留）'));
          loadState();
        }).catch(function (err) {
          showToast('切换失败：' + err.message);
          render();
        });
        return;
      }
      if (ui.cfgDraft && ui.cfgDraft.modelConfig) {
        if (t.id === 'eaCfgCopyModel') { ui.cfgDraft.modelConfig.copyModelKey = String(t.value || '').trim(); render(); return; }
        if (t.id === 'eaCfgCopyThinking') { ui.cfgDraft.modelConfig.copyThinkingLevel = String(t.value || 'auto').trim(); render(); return; }
        if (t.id === 'eaCfgTagModel') { ui.cfgDraft.modelConfig.tagModelKey = String(t.value || '').trim(); render(); return; }
        if (t.id === 'eaCfgTagThinking') { ui.cfgDraft.modelConfig.tagThinkingLevel = String(t.value || 'auto').trim(); render(); return; }
        if (t.id === 'eaCfgImgModel') { ui.cfgDraft.modelConfig.imageModel = String(t.value || '').trim(); render(); return; }
        if (t.id === 'eaCfgImgRes') { ui.cfgDraft.modelConfig.imageResolution = String(t.value || '1.5k').trim(); render(); return; }
        if (t.id === 'eaCfgImgUnlimited') { ui.cfgDraft.modelConfig.imageUnlimited = t.value !== 'paid'; ui.cfgDraft.modelConfig.imageUnlimitedGuard = null; render(); return; }
        if (t.id === 'eaCfgImgRatio') { ui.cfgDraft.modelConfig.imageAspectRatio = String(t.value || '3:4').trim(); render(); return; }
        if (t.id === 'eaCfgVidModel') { ui.cfgDraft.modelConfig.videoModel = String(t.value || 'dreamina_seedance_40_vision').trim(); render(); return; }
        if (t.id === 'eaCfgVidRes') { ui.cfgDraft.modelConfig.videoResolution = String(t.value || '720p').trim(); render(); return; }
      }
      if (t.dataset && t.dataset.wallPageSize) {
        var nextSz = Number(t.value) || 8;
        ui.wallPageSize = [8, 16, 32, 128].indexOf(nextSz) >= 0 ? nextSz : 8;
        ui.wallPages = { launch: 1, media: 1, products: 1, cases: 1 };
        render();
        return;
      }
      if (t.id === 'eaMediaProfileSelect' && ui.mediaDetailModal) {
        var selPid = String(t.value || '').trim();
        var mObjP = ((ui.data && Array.isArray(ui.data.mediaAssets)) ? ui.data.mediaAssets : []).find(function (x) { return x && x.id === ui.mediaDetailModal.id; });
        if (mObjP) {
          api('/media-assets/' + encodeURIComponent(mObjP.id), { method: 'PATCH', body: { baseProfileId: selPid } }).then(function () {
            mObjP.baseProfileId = selPid;
            showToast('已更新关联产品');
            render();
          }).catch(function (err) { showToast(err.message); });
        }
        return;
      }
      if (t.id === 'eaMediaDetailTitle' && ui.mediaDetailModal) {
        var newMT = String(t.value || '').trim();
        var mObjT = ((ui.data && Array.isArray(ui.data.mediaAssets)) ? ui.data.mediaAssets : []).find(function (x) { return x && x.id === ui.mediaDetailModal.id; });
        if (mObjT && newMT) {
          api('/media-assets/' + encodeURIComponent(mObjT.id), { method: 'PATCH', body: { title: newMT } }).then(function () {
            mObjT.title = newMT;
            showToast('已保存素材名称');
            render();
          }).catch(function (err) { showToast(err.message); });
        }
        return;
      }
      if (t.id === 'eaGenContentTypeSelect' && ui.taskModal) {
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        var nextCt = t.value === 'note' ? 'note' : 'card';
        ui.taskModal.contextRefs.contentType = nextCt;
        if (nextCt === 'note') {
          ui.taskModal.heading = '生成带货图文';
          ui.taskModal.contextRefs.paradigm = ui.taskModal.contextRefs.paradigm || '开箱实测';
          ui.taskModal.contextRefs.imageMode = ui.taskModal.contextRefs.imageMode || 'ai_ugc';
          ui.taskModal.contextRefs.aspectRatio = '3:4';
          if (/商品卡|主图/.test(ui.taskModal.prompt || '')) {
            ui.taskModal.prompt = '按真人手机实拍 UGC 视角创作 3:4 带货图文，强电商意图并自然引导左下角商品卡';
          }
        } else {
          ui.taskModal.heading = '生成商品卡';
          ui.taskModal.contextRefs.aspectRatio = '1:1';
        }
        render();
        return;
      }
      if (t.id === 'eaNoteParadigmSelect' && ui.taskModal) {
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        ui.taskModal.contextRefs.paradigm = t.value || '开箱实测';
        refreshModalPromptPreview();
        return;
      }
      if (t.id === 'eaVariantAxisSelect' && ui.taskModal) {
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        ui.taskModal.contextRefs.variantAxis = t.value || 'hook';
        refreshModalPromptPreview();
        return;
      }
      if (t.dataset && t.dataset.sceneBgrefIdx !== undefined && ui.peDraft) {
        var bgIdx = Number(t.dataset.sceneBgrefIdx);
        if (Array.isArray(ui.peDraft.sceneImages) && ui.peDraft.sceneImages[bgIdx]) {
          ui.peDraft.sceneImages[bgIdx].bgSceneRefId = String(t.value || '').trim();
          render();
        }
        return;
      }
      if (t.id === 'eaNoteImgModeSelect' && ui.taskModal) {
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        ui.taskModal.contextRefs.imageMode = t.value === 'reuse_set' ? 'reuse_set' : (t.value === 'cover_only' ? 'cover_only' : 'ai_ugc');
        render();
        refreshModalPromptPreview();
        return;
      }
      if (t.id === 'eaVideoParadigmSelect' && ui.taskModal) {
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        ui.taskModal.contextRefs.paradigm = t.value || '开箱上手';
        refreshModalPromptPreview();
        return;
      }
      if (t.id === 'eaVideoModeSelect' && ui.taskModal) {
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        ui.taskModal.contextRefs.videoMode = t.value === 'reuse_main_video' ? 'reuse_main_video' : (t.value === 'cover_only' ? 'cover_only' : 'ai_seedance');
        render();
        refreshModalPromptPreview();
        return;
      }
      if (t.id === 'eaVideoDurSelect' && ui.taskModal) {
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        ui.taskModal.contextRefs.durationSec = Number(t.value) || 5;
        render();
        refreshModalPromptPreview();
        return;
      }
      if (t.id === 'eaJimengVideoModelSelect' && ui.taskModal) {
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        ui.taskModal.contextRefs.jimengVideoModel = t.value || '';
        render();
        return;
      }
      if (t.id === 'eaVeProfileSelect' && ui.veDraft) {
        var pickedVProf = getProfile(t.value);
        if (pickedVProf) {
          ui.veDraft.baseProfileId = pickedVProf.id;
          ui.veDraft.douyinProductId = pickedVProf.douyinProductId || (pickedVProf.publishStatus === 'published' ? pickedVProf.code : '');
          render();
        }
        return;
      }
      if (t.id === 'eaVeReplaceVideoInput' && t.files && t.files[0] && ui.veDraft) {
        uploadVideoFile(t.files[0], function (savedName) {
          ui.veDraft.videoFile = savedName;
          showToast('已替换本地带货视频，点击「保存」生效');
          render();
        });
        t.value = '';
        return;
      }
      if (t.id === 'eaVeReplaceCoverInput' && t.files && t.files[0] && ui.veDraft) {
        uploadImageFile(t.files[0], function (savedName) {
          ui.veDraft.coverImage = savedName;
          showToast('已替换视频首帧封面，点击「保存」生效');
          render();
        });
        t.value = '';
        return;
      }
      if (t.id === 'eaNeProfileSelect' && ui.neDraft) {
        var pickedProf = getProfile(t.value);
        if (pickedProf) {
          ui.neDraft.baseProfileId = pickedProf.id;
          ui.neDraft.douyinProductId = pickedProf.douyinProductId || (pickedProf.publishStatus === 'published' ? pickedProf.code : '');
          render();
        }
        return;
      }
      if (t.id === 'eaRepImportInput' && t.files && t.files.length && ui.taskModal && !ui.taskModal.task) {
        var impFiles = Array.prototype.slice.call(t.files);
        ui.taskModal.wizReplicateSlides = Array.isArray(ui.taskModal.wizReplicateSlides) ? ui.taskModal.wizReplicateSlides : [];
        impFiles.forEach(function (f) {
          if (ui.taskModal.wizReplicateSlides.length >= 9) return;
          if (/^video\//i.test(f.type) || /\.(mp4|mov|webm)$/i.test(f.name || '')) {
            uploadVideoFile(f, function (savedVid) {
              if (ui.taskModal && Array.isArray(ui.taskModal.wizReplicateSlides) && ui.taskModal.wizReplicateSlides.length < 9) {
                ui.taskModal.wizReplicateSlides.push({ image: '', video: savedVid, pvtZip: '', isLive: true, selected: true });
                ui.taskModal.wizPreviewIdx = ui.taskModal.wizReplicateSlides.length - 1;
                showToast('已导入实况/视频');
                render();
              }
            });
          } else {
            uploadImageFile(f, function (savedImg) {
              if (ui.taskModal && Array.isArray(ui.taskModal.wizReplicateSlides) && ui.taskModal.wizReplicateSlides.length < 9) {
                ui.taskModal.wizReplicateSlides.push({ image: savedImg, video: '', pvtZip: '', isLive: false, selected: true });
                ui.taskModal.wizPreviewIdx = ui.taskModal.wizReplicateSlides.length - 1;
                showToast('已导入图片');
                render();
              }
            });
          }
        });
        t.value = '';
        return;
      }
      if (t.id === 'eaRepReplaceInput' && t.files && t.files[0] && ui.taskModal && !ui.taskModal.task) {
        var rf = t.files[0];
        var repSl = Array.isArray(ui.taskModal.wizReplicateSlides) ? ui.taskModal.wizReplicateSlides : [];
        var rTargetIdx = Math.min(Math.max(0, Number(ui.taskModal.wizPreviewIdx || 0)), Math.max(0, repSl.length - 1));
        if (/^video\//i.test(rf.type) || /\.(mp4|mov|webm)$/i.test(rf.name || '')) {
          uploadVideoFile(rf, function (savedVid) {
            if (repSl[rTargetIdx]) {
              repSl[rTargetIdx] = Object.assign({}, repSl[rTargetIdx], { video: savedVid, pvtZip: '', isLive: true });
              showToast('已替换第 ' + (rTargetIdx + 1) + ' 张实况/视频');
              render();
            }
          });
        } else {
          uploadImageFile(rf, function (savedImg) {
            if (repSl[rTargetIdx]) {
              repSl[rTargetIdx] = Object.assign({}, repSl[rTargetIdx], { image: savedImg, video: '', pvtZip: '', isLive: false });
              showToast('已替换第 ' + (rTargetIdx + 1) + ' 张图片');
              render();
            }
          });
        }
        t.value = '';
        return;
      }

      if (t.id === 'eaDashUploadLiveInput' && t.files && t.files.length) {
        ui.dashComp.uploading = true;
        render();
        importMediaFilesBatch(t.files, { importMode: 'live' }).then(function (items) {
          var it0 = Array.isArray(items) ? items[0] : null;
          if (!it0) {
            ui.dashComp.uploading = false;
            render();
            return;
          }
          var casePayload = {
            title: String(it0.title || it0.video || '本地上传Live').trim(),
            platform: 'xiaohongshu',
            imageUrl: it0.image || '',
            images: it0.image ? [it0.image] : [],
            hasLivePhoto: Boolean(it0.video),
            liveMedia: it0.video ? [{ image: it0.image || '', video: it0.video, pvtZip: it0.pvtZip || '', isLive: true }] : [],
          };
          return api('/viral-refs', { method: 'POST', body: casePayload }).then(function (createdCase) {
            ui.dashComp.uploading = false;
            var newLv = {
              id: 'c:' + ((createdCase && createdCase.id) || it0.id) + ':0',
              caseId: (createdCase && createdCase.id) || it0.id,
              caseTitle: (createdCase && createdCase.title) || it0.title || '本地上传Live',
              slideIdx: 0,
              liveOrder: 1,
              title: (createdCase && createdCase.title) || it0.title || '本地上传Live',
              image: it0.image || '',
              video: it0.video || '',
              pvtZip: it0.pvtZip || '',
              isLive: true,
            };
            var curLvs = Array.isArray(ui.dashComp.refLives) ? ui.dashComp.refLives.slice() : [];
            curLvs.unshift(newLv);
            ui.dashComp.refLives = curLvs;
            if (ui.dashComp.mode === 'auto') ui.dashComp.mode = 'product_only';
            ui.dashComp.swapSlot = '';
            showToast('已加入案例库并挂载为参考 Live');
            loadState();
          });
        }).catch(function (err) {
          ui.dashComp.uploading = false;
          showToast('上传失败：' + (err && err.message ? err.message : err));
          render();
        });
        t.value = '';
        return;
      }
      if (t.id === 'eaDashUploadRefInput' && t.files && t.files[0]) {
        var rFile = t.files[0];
        t.value = '';
        var upTgt = ui.dashComp.uploadTarget || (ui.dashComp.mode === 'bg_only' ? 'bg' : (ui.dashComp.mode === 'hand_only' ? 'hand' : 'product'));
        var rMode = upTgt === 'bg' ? 'bg_only' : (upTgt === 'hand' ? 'hand_only' : 'product_only');
        ui.dashComp.uploadTarget = '';
        ui.dashComp.uploading = true;
        render();
        uploadImageFile(rFile, function (savedName) {
          var baseNm = String(rFile.name || '').replace(/\.[^.]+$/, '').trim() || '参考图';
          if (rMode === 'bg_only' || rMode === 'hand_only') {
            api('/scene-library', {
              method: 'POST',
              body: { items: [{ image: savedName, filename: rFile.name || savedName, name: baseNm, assetKind: rMode === 'hand_only' ? 'hand' : 'scene', source: 'real_shot' }] },
            }).then(function (saved) {
              ui.dashComp.uploading = false;
              var created = Array.isArray(saved) ? saved[0] : saved;
              if (created && created.id) {
                if (rMode === 'hand_only') { ui.dashComp.refHandId = created.id; ui.dashComp.mode = 'hand_only'; }
                else { ui.dashComp.refSceneId = created.id; ui.dashComp.mode = 'bg_only'; }
              }
              ui.dashComp.swapSlot = '';
              showToast(rMode === 'hand_only' ? '已上传并挂载手模图' : '已上传并挂载背景图');
              loadState();
            }).catch(function (err) {
              ui.dashComp.uploading = false;
              showToast('上传失败：' + (err && err.message ? err.message : err));
              render();
            });
          } else {
            ui.dashComp.uploading = false;
            var curImgs = Array.isArray(ui.dashComp.refProductImages) ? ui.dashComp.refProductImages.slice() : [];
            if (curImgs.indexOf(savedName) < 0) curImgs.push(savedName);
            ui.dashComp.refProductImages = curImgs.slice(0, 4);
            ui.dashComp.mode = 'product_only';
            ui.dashComp.swapSlot = '';
            showToast('已上传并挂载产品图');
            render();
          }
        });
        return;
      }
      if (t.id === 'eaMediaImportInput' && t.files && t.files.length) {
        var pickedFiles = Array.from(t.files);
        var defaultProfId = (ui.data && Array.isArray(ui.data.baseProfiles) && ui.data.baseProfiles[0])
          ? ui.data.baseProfiles[0].id
          : '';
        ui.mediaImportModal = {
          files: pickedFiles,
          profileId: defaultProfId,
          scene: '',
          customScene: '',
          assembleCard: false,
          importing: false,
        };
        t.value = '';
        render();
        return;
      }
      if (t.id === 'eaCaseAddSlideInput' && t.files && t.files.length && ui.caseDetailModal && ui.caseDetailModal.draft) {
        importMediaFilesBatch(t.files, { importMode: 'live' }).then(function (items) {
          if (!items.length || !ui.caseDetailModal || !ui.caseDetailModal.draft) return;
          var list = ui.caseDetailModal.draft.liveMedia || [];
          var addedCnt = 0;
          var anyVid = false;
          items.forEach(function (it) {
            if (!it || list.length >= 9) return;
            list.push({
              image: it.image || '001.jpg',
              video: it.video || '',
              pvtZip: it.pvtZip || '',
              isLive: Boolean(it.video),
            });
            if (it.video) anyVid = true;
            addedCnt += 1;
          });
          ui.caseDetailModal.draft.liveMedia = list;
          if (addedCnt > 0) {
            ui.caseDetailModal.slideIdx = Math.max(0, list.length - 1);
            ui.caseDetailModal.dirty = true;
            showToast('已导入 ' + addedCnt + ' 个案例素材' + (anyVid ? '（含实况/视频）' : '') + '，点「保存」生效');
            render();
          }
        }).catch(function (err) {
          showToast('导入失败：' + err.message);
        });
        t.value = '';
        return;
      }
      if (t.id === 'eaCaseReplaceSlideInput' && t.files && t.files[0] && ui.caseDetailModal && ui.caseDetailModal.draft) {
        var repCaseIdx = Math.max(0, Number(ui.caseDetailModal.slideIdx || 0));
        importMediaFilesBatch(t.files, { importMode: 'live' }).then(function (items) {
          var first = items && items[0];
          if (!first || !ui.caseDetailModal || !ui.caseDetailModal.draft) return;
          var list = ui.caseDetailModal.draft.liveMedia || [];
          if (repCaseIdx >= 0 && repCaseIdx < list.length) {
            list[repCaseIdx] = {
              image: first.image || list[repCaseIdx].image || '001.jpg',
              video: first.video || '',
              pvtZip: first.pvtZip || '',
              isLive: Boolean(first.video),
            };
            ui.caseDetailModal.dirty = true;
            showToast('已替换第 ' + (repCaseIdx + 1) + ' 张' + (first.video ? '实况/视频' : '图片') + '，点「保存」生效');
            render();
          }
        }).catch(function (err) {
          showToast('替换失败：' + err.message);
        });
        t.value = '';
        return;
      }
      if (t.id === 'eaNeAddImgInput' && t.files && t.files.length && ui.neDraft) {
        importMediaFilesBatch(t.files, { importMode: 'live' }).then(function (items) {
          if (!items.length) return;
          ui.neDraft.images = Array.isArray(ui.neDraft.images) ? ui.neDraft.images : [];
          var hasExistingLive = Boolean(ui.neDraft.hasLivePhoto || (Array.isArray(ui.neDraft.liveMedia) && ui.neDraft.liveMedia.length > 0));
          var anyNewVid = items.some(function (it) { return Boolean(it && it.video); });
          if (hasExistingLive || anyNewVid) {
            ui.neDraft.liveMedia = Array.isArray(ui.neDraft.liveMedia) ? ui.neDraft.liveMedia.slice() : [];
            while (ui.neDraft.liveMedia.length < ui.neDraft.images.length) {
              ui.neDraft.liveMedia.push({ image: ui.neDraft.images[ui.neDraft.liveMedia.length] || '', video: '', pvtZip: '', isLive: false });
            }
          }
          var addedCnt = 0;
          items.forEach(function (it) {
            if (!it || ui.neDraft.images.length >= 9) return;
            var coverImg = it.image || '001.jpg';
            ui.neDraft.images.push(coverImg);
            if (Array.isArray(ui.neDraft.liveMedia)) {
              ui.neDraft.liveMedia.push({
                image: coverImg,
                video: it.video || '',
                pvtZip: it.pvtZip || '',
                isLive: Boolean(it.video),
              });
            }
            if (it.video) ui.neDraft.hasLivePhoto = true;
            addedCnt += 1;
          });
          if (addedCnt > 0) {
            ui.neHeroIdx = Math.max(0, ui.neDraft.images.length - 1);
            showToast('已导入 ' + addedCnt + ' 个图文素材' + (anyNewVid ? '（含实况/视频）' : ''));
            render();
          }
        }).catch(function (err) {
          showToast('导入失败：' + err.message);
        });
        t.value = '';
        return;
      }
      if (t.id === 'eaNeReplaceImgInput' && t.files && t.files[0] && ui.neDraft && ui.replacingMedia) {
        var rIdx = ui.replacingMedia.idx;
        ui.replacingMedia = null;
        importMediaFilesBatch(t.files, { importMode: 'live' }).then(function (items) {
          var first = items && items[0];
          if (!first) return;
          if (rIdx >= 0 && rIdx < ui.neDraft.images.length) {
            var coverImg = first.image || ui.neDraft.images[rIdx] || '001.jpg';
            ui.neDraft.images[rIdx] = coverImg;
            if (first.video || (Array.isArray(ui.neDraft.liveMedia) && ui.neDraft.liveMedia.length > 0)) {
              ui.neDraft.liveMedia = Array.isArray(ui.neDraft.liveMedia) ? ui.neDraft.liveMedia.slice() : [];
              while (ui.neDraft.liveMedia.length < ui.neDraft.images.length) {
                ui.neDraft.liveMedia.push({ image: ui.neDraft.images[ui.neDraft.liveMedia.length] || '', video: '', pvtZip: '', isLive: false });
              }
              ui.neDraft.liveMedia[rIdx] = {
                image: coverImg,
                video: first.video || '',
                pvtZip: first.pvtZip || '',
                isLive: Boolean(first.video),
              };
              ui.neDraft.hasLivePhoto = ui.neDraft.liveMedia.some(function (m) { return Boolean(m && (m.video || m.isLive)); });
            }
            showToast('已替换第 ' + (rIdx + 1) + ' 张' + (first.video ? '实况/视频' : '图片'));
            render();
          }
        }).catch(function (err) {
          showToast('替换失败：' + err.message);
        });
        t.value = '';
        return;
      }
      if (t.id === 'eaCopyProfileSelect') {
        ui.copyProfileId = t.value || '';
        if (ui.copyProfileId) {
          var selP = getProfile(ui.copyProfileId);
          if (selP) {
            ui.copyProductInput = selP.shortTitle || selP.title || '';
            ui.copyPointsInput = (selP.sellingPoints || []).join('，');
          }
        }
        render();
        return;
      }
      if (t.id === 'eaNoteTypeSelect' && ui.taskModal) {
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        ui.taskModal.contextRefs.noteType = t.value === 'organic' ? 'organic' : 'cart';
        render();
        refreshModalPromptPreview();
        return;
      }
      if (t.id === 'eaSourceSetSelect' && ui.taskModal) {
        var selSetVal = String(t.value || '').trim();
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        ui.taskModal.contextRefs.sourceImageSetId = selSetVal;
        var sChip = (ui.taskModal.chips || []).find(function (c) { return c.type === 'profile' && c.id; });
        var sProf = getProfile(ui.taskModal.contextRefs.profileId || (sChip && sChip.id));
        if (sProf) {
          var sArr = Array.isArray(sProf.imageSets) ? sProf.imageSets : [];
          var sHit = selSetVal ? (sArr.find(function (s) { return s && s.id === selSetVal; }) || sArr[0]) : sArr[0];
          var sFb = (sArr[0] && Array.isArray(sArr[0].mainImages) && sArr[0].mainImages.length)
            ? sArr[0].mainImages
            : (Array.isArray(sProf.mainImages) ? sProf.mainImages : []);
          var sMains = (sHit && Array.isArray(sHit.mainImages) && sHit.mainImages.length) ? sHit.mainImages : sFb;
          var sCt = ui.taskModal.contextRefs.contentType === 'video' ? 'video' : (ui.taskModal.contextRefs.contentType === 'card' ? 'card' : 'note');
          var sPicked = sMains.slice(0, sCt === 'note' ? Math.min(4, sMains.length) : sMains.length);
          ui.taskModal.wizSelectedBaseImages = sPicked;
          ui.taskModal.contextRefs.selectedBaseImages = sPicked.slice();
        }
        render();
        refreshModalPromptPreview();
        return;
      }
      if (t.id === 'eaImageEditModeSelect' && ui.taskModal) {
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        ui.taskModal.contextRefs.imageEditMode = (t.value === 'copy_and_bg' || t.value === 'bg_only') ? t.value : 'copy_only';
        render();
        refreshModalPromptPreview();
        return;
      }
      if (t.id === 'eaSceneCountSelect' && ui.taskModal) {
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        ui.taskModal.contextRefs.sceneCount = Math.max(1, Math.min(6, Number(t.value) || 3));
        render();
        refreshModalPromptPreview();
        return;
      }
      if (t.id === 'eaSceneImageSelect' && ui.taskModal) {
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        ui.taskModal.contextRefs.sceneImageId = String(t.value || '').trim();
        render();
        refreshModalPromptPreview();
        return;
      }
      if (t.id === 'eaCopyAssetSelect' && ui.taskModal) {
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        var rawPick = String(t.value || '').trim();
        if (!rawPick) {
          ui.taskModal.contextRefs.sceneId = '';
          ui.taskModal.contextRefs.variantId = '';
          ui.taskModal.contextRefs.copyPackId = '';
          ui.taskModal.contextRefs.copyAssetId = '';
        } else if (rawPick.indexOf('scene::') === 0) {
          var sParts = rawPick.split('::');
          ui.taskModal.contextRefs.sceneId = sParts[1] || '';
          if (!ui.taskModal.contextRefs.sceneImageId || String(ui.taskModal.contextRefs.sceneImageId).indexOf('scl_') !== 0) {
            ui.taskModal.contextRefs.sceneImageId = sParts[1] || '';
          }
          ui.taskModal.contextRefs.variantId = sParts[2] || '';
          ui.taskModal.contextRefs.copyPackId = '';
          ui.taskModal.contextRefs.copyAssetId = '';
        } else {
          var segs = rawPick.split('::');
          ui.taskModal.contextRefs.sceneId = '';
          ui.taskModal.contextRefs.variantId = '';
          ui.taskModal.contextRefs.copyPackId = segs[0] || '';
          ui.taskModal.contextRefs.copyAssetId = (segs[1] && segs[1] !== 'card') ? segs[1] : '';
        }
        render();
        refreshModalPromptPreview();
        return;
      }
      if (t.id === 'eaJimengScopeSelect' && ui.taskModal) {
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        ui.taskModal.contextRefs.imageScope = t.value === 'first' ? 'first' : 'all';
        render();
        return;
      }
      if (t.id === 'eaJimengModelSelect' && ui.taskModal) {
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        ui.taskModal.contextRefs.jimengModel = t.value || '';
        var jmList = (ui.jimengMeta && ui.jimengMeta.models) || [];
        var pickedM = jmList.find(function (x) { return x.key === t.value; }) || jmList[0];
        if (pickedM && Array.isArray(pickedM.resolutions) && pickedM.resolutions.length) {
          var curR = ui.taskModal.contextRefs.jimengResolution || '1.5k';
          if (pickedM.resolutions.indexOf(curR) < 0) {
            ui.taskModal.contextRefs.jimengResolution = pickedM.resolutions.indexOf('1.5k') >= 0 ? '1.5k' : pickedM.resolutions[0];
          }
        }
        render();
        return;
      }
      if (t.id === 'eaJimengResSelect' && ui.taskModal) {
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        ui.taskModal.contextRefs.jimengResolution = t.value || '1.5k';
        ui.taskModal.contextRefs.jimengResolutionUserPicked = true;
        render();
        return;
      }
      if (t.id === 'eaSelectAllChk') {
        api('/queue/select-all', { method: 'PATCH', body: { checked: t.checked } }).then(loadState);
        return;
      }
      if (ui.apConfirmModal && t.id === 'eaApModalInterval') {
        ui.apConfirmModal.intervalMin = Math.max(5, Math.min(240, Number(t.value || 30)));
        return;
      }
      if (ui.apConfirmModal && t.id === 'eaApModalLiveTarget') {
        ui.apConfirmModal.dailyLiveTarget = Math.max(1, Math.min(30, Number(t.value || 3)));
        return;
      }
      if (ui.apConfirmModal && t.id === 'eaApModalNoteTarget') {
        ui.apConfirmModal.dailyNoteTarget = Math.max(1, Math.min(20, Number(t.value || 2)));
        return;
      }
      if (ui.apConfirmModal && t.dataset && t.dataset.apActIdx !== undefined) {
        var aIdx = Number(t.dataset.apActIdx);
        if (ui.apConfirmModal.actions && ui.apConfirmModal.actions[aIdx]) {
          ui.apConfirmModal.actions[aIdx].checked = Boolean(t.checked);
          render();
        }
        return;
      }
      if (ui.apConfirmModal && t.dataset && t.dataset.apRuleIdx !== undefined) {
        var rIdx = Number(t.dataset.apRuleIdx);
        if (ui.apConfirmModal.rules && ui.apConfirmModal.rules[rIdx]) {
          ui.apConfirmModal.rules[rIdx].enabled = Boolean(t.checked);
          render();
        }
        return;
      }
      if (t.dataset && t.dataset.chkQueue) {
        api('/queue/' + encodeURIComponent(t.dataset.chkQueue), { method: 'PATCH', body: { checked: t.checked } }).then(loadState);
        return;
      }
      if (t.dataset && t.dataset.inlineCode) {
        api('/profiles/' + encodeURIComponent(t.dataset.inlineCode) + '/code', { method: 'PATCH', body: { code: t.value } })
          .then(function () { showToast('已更新资料编码'); loadState(); })
          .catch(function (err) { showToast(err.message); loadState(); });
        return;
      }
      if (t.id === 'eaViralFileInput' && t.files && t.files[0]) {
        var f = t.files[0];
        uploadImageFile(f, function (savedName) {
          api('/viral-refs', { method: 'POST', body: { title: f.name.replace(/\.[^.]+$/, ''), imageUrl: savedName } })
            .then(function (created) {
              showToast('已导入爆款参考并完成拆解');
              loadState().then(function () { openCaseDetailModalById(created.id); });
            });
        });
        t.value = '';
        return;
      }
      if (t.id === 'eaReplaceViralImg' && t.files && t.files[0] && ui.activeViralId) {
        uploadImageFile(t.files[0], function (savedName) {
          api('/viral-refs/' + encodeURIComponent(ui.activeViralId), { method: 'PATCH', body: { imageUrl: savedName } })
            .then(function () { ui.viralCleared = false; showToast('已更新爆款参考图'); loadState(); });
        });
        t.value = '';
        return;
      }
      if (t.id === 'eaPeMainImgInput' && t.files && t.files.length && ui.peDraft) {
        var actMainSet = getActiveImageSet(ui.peDraft);
        uploadImageFiles(t.files, function (savedName) {
          if (actMainSet) actMainSet.mainImages.push(savedName);
        }, function (cnt) {
          if (cnt > 0) {
            hydrateDraftFromSets(ui.peDraft);
            ui.peHeroIdx = Math.max(0, ui.peDraft.mainImages.length - 1);
            ui.pePreviewSource = 'main';
            showToast('已添加 ' + cnt + ' 张主图到「' + (actMainSet ? actMainSet.name : '当前套图') + '」');
            render();
          }
        });
        t.value = '';
        return;
      }
      if (t.id === 'eaPeMainVideoInput' && t.files && t.files[0] && ui.peDraft) {
        var actVidSet = getActiveImageSet(ui.peDraft);
        uploadVideoFile(t.files[0], function (savedName) {
          if (actVidSet) {
            actVidSet.mainVideo = savedName;
            actVidSet.mainVideoCover = '';
            actVidSet.disableMainVideo = false;
          }
          hydrateDraftFromSets(ui.peDraft);
          ui.pePreviewSource = 'video';
          showToast('已导入主图视频到当前套图，点击「保存」生效');
          render();
        });
        t.value = '';
        return;
      }
      if (t.id === 'eaPeDetailImgInput' && t.files && t.files.length && ui.peDraft) {
        var actDetSet = getActiveImageSet(ui.peDraft);
        uploadImageFiles(t.files, function (savedName) {
          if (actDetSet) actDetSet.detailImages.push(savedName);
        }, function (cnt) {
          if (cnt > 0) {
            hydrateDraftFromSets(ui.peDraft);
            showToast('已添加 ' + cnt + ' 张详情图到「' + (actDetSet ? actDetSet.name : '当前套图') + '」');
            render();
          }
        });
        t.value = '';
        return;
      }
      if (t.id === 'eaPeReplaceMediaInput' && t.files && t.files[0] && ui.peDraft && ui.replacingMedia) {
        var repInfo = ui.replacingMedia;
        ui.replacingMedia = null;
        uploadImageFile(t.files[0], function (savedName) {
          replaceDraftMediaImage(ui.peDraft, repInfo.kind, repInfo.idx, savedName);
        });
        t.value = '';
        return;
      }
      if (t.id === 'eaTopicProfileFilter') {
        ui.topicProfileFilter = t.value || '';
        render();
        return;
      }
      if (t.id === 'eaModalHandUploadInput' && t.files && t.files[0] && ui.taskModal) {
        var hdFile = t.files[0];
        t.value = '';
        ui.modalHandUploading = true;
        render();
        uploadImageFile(hdFile, function (savedName) {
          var hdTitle = String(hdFile.name || '').replace(/\.[^.]+$/, '').trim() || '手模参考';
          api('/scene-library', {
            method: 'POST',
            body: { items: [{ image: savedName, filename: hdFile.name || savedName, name: hdTitle, assetKind: 'hand', source: 'real_shot' }] },
          }).then(function (saved) {
            ui.modalHandUploading = false;
            var newHand = Array.isArray(saved) ? saved[0] : saved;
            return loadState().then(function () {
              if (ui.taskModal && !ui.taskModal.task && newHand && newHand.id) {
                ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
                ui.taskModal.contextRefs.handImageId = newHand.id;
                ui.taskModal.contextRefs.liveReplicateEditMode = 'hand_only';
                render();
              }
              showToast('已导入并选中该手模参考图');
            });
          }).catch(function (err) {
            ui.modalHandUploading = false;
            showToast('导入手模失败：' + (err && err.message ? err.message : err));
            render();
          });
        });
        return;
      }
      if (t.id === 'eaModalSceneUploadInput' && t.files && t.files[0] && ui.taskModal) {
        var modFile = t.files[0];
        t.value = '';
        ui.modalSceneUploading = true;
        render();
        uploadImageFile(modFile, function (savedName) {
          var baseTitle = String(modFile.name || '').replace(/\.[^.]+$/, '').trim() || '实拍场景';
          api('/scene-library', {
            method: 'POST',
            body: { items: [{ image: savedName, filename: modFile.name || savedName, name: baseTitle, source: 'real_shot' }] },
          }).then(function (saved) {
            ui.modalSceneUploading = false;
            var newAsset = Array.isArray(saved) ? saved[0] : saved;
            return loadState().then(function () {
              if (ui.taskModal && !ui.taskModal.task && newAsset && newAsset.id) {
                ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
                ui.taskModal.contextRefs.sceneImageId = newAsset.id;
                ui.taskModal.sceneUserPicked = true;
                ui.taskModal.contextRefs.imageEditMode = 'bg_only';
                var mCt = ui.taskModal.contextRefs.contentType === 'video' ? 'video' : (ui.taskModal.contextRefs.contentType === 'note' ? 'note' : 'card');
                if (mCt === 'note' && ui.taskModal.contextRefs.imageMode === 'reuse_set') ui.taskModal.contextRefs.imageMode = 'cover_only';
                if (mCt === 'video' && ui.taskModal.contextRefs.videoMode === 'reuse_main_video') ui.taskModal.contextRefs.videoMode = 'ai_seedance';
                render();
                refreshModalPromptPreview();
              }
              showToast('✓ 已上传并选中该实拍场景');
            });
          }).catch(function (err) {
            ui.modalSceneUploading = false;
            showToast('上传场景失败：' + (err && err.message ? err.message : err));
            render();
          });
        });
        return;
      }
      if (t.id === 'eaSceneLibUploadInput' && t.files && t.files.length) {
        var filesArr = Array.prototype.slice.call(t.files);
        t.value = '';
        var uploadAsPain = ui.sceneLibKindFilter === 'pain';
        ui.sceneLibUploading = true;
        render();
        Promise.all(filesArr.map(function (file) {
          return new Promise(function (resolve) {
            uploadImageFile(file, function (savedName) {
              var baseTitle = String(file.name || '').replace(/\.[^.]+$/, '').trim();
              resolve({
                image: savedName,
                filename: file.name || savedName,
                name: baseTitle,
                source: 'real_shot',
                assetKind: uploadAsPain ? 'pain' : 'scene',
                spaceType: uploadAsPain ? '损失痛点' : '',
              });
            });
          });
        })).then(function (uploadedItems) {
          var validItems = uploadedItems.filter(function (x) { return x && x.image; });
          if (validItems.length === 0) {
            ui.sceneLibUploading = false;
            render();
            return;
          }
          return api('/scene-library', { method: 'POST', body: { items: validItems } }).then(function (saved) {
            ui.sceneLibUploading = false;
            var cnt = Array.isArray(saved) ? saved.length : validItems.length;
            showToast(uploadAsPain
              ? ('✓ 已入库 ' + cnt + ' 张全店共享痛点图，图文/视频封面将自动优先匹配')
              : ('✓ 已批量入库 ' + cnt + ' 张实拍场景图并自动打标，全店商品策划将优先复用'));
            loadState();
          });
        }).catch(function (err) {
          ui.sceneLibUploading = false;
          showToast('上传失败：' + (err && err.message ? err.message : err));
          render();
        });
        return;
      }
      if (t.id === 'eaWizCopyModelSelect' && ui.taskModal && !ui.taskModal.task) {
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        ui.taskModal.contextRefs.copyModelKey = String(t.value || '').trim();
        render();
        return;
      }
      if (t.id === 'eaWizCopyThinkingSelect' && ui.taskModal && !ui.taskModal.task) {
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        ui.taskModal.contextRefs.copyThinkingLevel = String(t.value || 'auto').trim();
        render();
        return;
      }
      if (t.id === 'eaWizLiveModelSelect' && ui.taskModal && !ui.taskModal.task) {
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        var lmVal = String(t.value || 'dreamina_seedance_40_vision').trim();
        ui.taskModal.contextRefs.jimengVideoModel = lmVal;
        ui.taskModal.contextRefs.enableUnlimited = /_vision$/i.test(lmVal);
        render();
        return;
      }
      if (t.id === 'eaWizLiveResSelect' && ui.taskModal && !ui.taskModal.task) {
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        ui.taskModal.contextRefs.jimengVideoResolution = String(t.value || '720p').trim().toLowerCase();
        render();
        return;
      }
      if (t.id === 'eaWizImgModelSelect' && ui.taskModal && !ui.taskModal.task) {
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        ui.taskModal.contextRefs.jimengModel = String(t.value || '').trim();
        render();
        return;
      }
      if (t.id === 'eaWizImgResSelect' && ui.taskModal && !ui.taskModal.task) {
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        ui.taskModal.contextRefs.jimengResolution = String(t.value || '1.5k').trim();
        render();
        return;
      }
      if (t.id === 'eaWizImgRatioSelect' && ui.taskModal && !ui.taskModal.task) {
        ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
        ui.taskModal.contextRefs.aspectRatio = String(t.value || '3:4').trim();
        render();
        return;
      }
      if (t.id === 'eaWizSwitchProfileSelect' && ui.taskModal && !ui.taskModal.task) {
        var nextPid = String(t.value || '').trim();
        var nextProf = getProfile(nextPid);
        if (nextProf) {
          ui.taskModal.contextRefs = ui.taskModal.contextRefs || {};
          ui.taskModal.contextRefs.profileId = nextProf.id;
          ui.taskModal.contextRefs.sourceImageSetId = '';
          ui.taskModal.badge = nextProf.shortTitle || nextProf.title || '';
          var pChipIdx = (ui.taskModal.chips || []).findIndex(function (c) { return c.type === 'profile'; });
          if (pChipIdx >= 0) {
            ui.taskModal.chips[pChipIdx] = { type: 'profile', id: nextProf.id, label: nextProf.shortTitle || nextProf.title };
          } else {
            ui.taskModal.chips = [{ type: 'profile', id: nextProf.id, label: nextProf.shortTitle || nextProf.title }].concat(ui.taskModal.chips || []);
          }
          var hasSceneInNext = (nextProf.sceneImages || []).some(function (s) {
            return s && s.id && s.id === ui.taskModal.contextRefs.sceneId;
          });
          if (!hasSceneInNext) {
            ui.taskModal.contextRefs.sceneId = '';
            ui.taskModal.contextRefs.variantId = '';
            if (ui.taskModal.wizSelectedTopic) ui.taskModal.wizSelectedTopic = Object.assign({}, ui.taskModal.wizSelectedTopic, { sceneId: '' });
          }
          var nextMains = Array.isArray(nextProf.mainImages) ? nextProf.mainImages : [];
          var ctSw = ui.taskModal.contextRefs.contentType === 'video' ? 'video' : (ui.taskModal.contextRefs.contentType === 'card' ? 'card' : 'note');
          var initPicked = nextMains.slice(0, ctSw === 'note' ? Math.min(4, nextMains.length) : nextMains.length);
          ui.taskModal.wizSelectedBaseImages = initPicked;
          ui.taskModal.contextRefs.selectedBaseImages = initPicked.slice();
          ui.taskModal.wizPreviewIdx = 0;
          showToast('✓ 已切换挂载商品：' + (nextProf.shortTitle || nextProf.title));
          render();
          runWizardAutoMatch(ui.taskModal, { forceScene: false });
        }
        return;
      }
      if (t.id === 'eaWizCopyCover' && ui.taskModal && !ui.taskModal.task) {
        ui.taskModal.wizCopy = ui.taskModal.wizCopy || {};
        ui.taskModal.wizCopy.coverLinesText = t.value;
        render();
        return;
      }
      if (t.dataset && t.dataset.wizFabeIdx != null && ui.taskModal && !ui.taskModal.task) {
        render();
        return;
      }
      if (t.id === 'eaPdpImgTagsInput' && ui.peDraft && ui.peDraft.id) {
        var tagFile = t.dataset.pdpImgFile || '';
        if (tagFile) {
          var parsedImgTags = String(t.value || '').split(/[\s,，、/|#]+/).map(function (x) { return x.trim(); }).filter(Boolean).slice(0, 6);
          ui.peDraft.imageMeta = ui.peDraft.imageMeta || {};
          var prevM = ui.peDraft.imageMeta[tagFile] || { role: '', tags: [] };
          ui.peDraft.imageMeta[tagFile] = { role: prevM.role || '', tags: parsedImgTags };
          api('/profiles/' + encodeURIComponent(ui.peDraft.id) + '/image-meta', {
            method: 'PATCH',
            body: { filename: tagFile, role: prevM.role || '', tags: parsedImgTags },
          }).then(function () {
            showToast('✓ 已保存底图细节标签');
            loadState();
          }).catch(function (err) { showToast(err.message); });
        }
        return;
      }
      if (t.dataset && t.dataset.sclId && t.dataset.sclField) {
        var sclId = t.dataset.sclId;
        var sclField = t.dataset.sclField;
        var curScl = (ui.data && Array.isArray(ui.data.sceneLibrary))
          ? ui.data.sceneLibrary.find(function (x) { return x.id === sclId; })
          : null;
        if (curScl) {
          var sclPatch = { id: curScl.id, image: curScl.image };
          if (sclField === 'audienceTags') {
            sclPatch.audienceTags = String(t.value || '').split(/[\s,，、/|#]+/).map(function (x) { return x.trim(); }).filter(Boolean).slice(0, 6);
          } else {
            sclPatch[sclField] = String(t.value || '').trim();
          }
          api('/scene-library', { method: 'POST', body: sclPatch })
            .then(function () {
              showToast('✓ 已保存场景标签');
              loadState();
            })
            .catch(function (err) { showToast(err.message); });
        }
        return;
      }
      if (t.id === 'eaPeSceneImgInput' && t.files && t.files.length && ui.peDraft) {
        var repScIdx = (typeof ui.replacingSceneIdx === 'number') ? ui.replacingSceneIdx : null;
        ui.replacingSceneIdx = null;
        ui.peDraft.sceneImages = Array.isArray(ui.peDraft.sceneImages) ? ui.peDraft.sceneImages : [];
        if (repScIdx !== null && ui.peDraft.sceneImages[repScIdx]) {
          uploadImageFile(t.files[0], function (savedName) {
            ui.peDraft.sceneImages[repScIdx].image = savedName;
            showToast('已替换场景图，点击右上角「保存」生效');
            render();
          });
        } else {
          Array.prototype.forEach.call(t.files, function (f) {
            uploadImageFile(f, function (savedName) {
              var label = String(f.name || '').replace(/\.[^.]+$/, '').slice(0, 32) || ('实拍场景 ' + (ui.peDraft.sceneImages.length + 1));
              ui.peDraft.sceneImages.unshift({
                id: 'scn_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6),
                scene: label,
                image: savedName,
                prompt: '',
                aspectRatio: '3:4',
              });
              showToast('已添加实拍场景图，点击右上角「保存」生效');
              render();
            });
          });
        }
        t.value = '';
        return;
      }
      if (t.id === 'eaPeSkuImgInput' && t.files && t.files[0] && ui.peDraft) {
        var actSkuSet = getActiveImageSet(ui.peDraft);
        uploadImageFile(t.files[0], function (savedName) {
          var targetColor = ui.uploadingSpecColor
            || (ui.peDraft.specs[ui.uploadingSkuIdx] && ui.peDraft.specs[ui.uploadingSkuIdx].color)
            || '';
          if (targetColor && actSkuSet) {
            actSkuSet.specImages = actSkuSet.specImages || {};
            actSkuSet.specImages[targetColor] = savedName;
            hydrateDraftFromSets(ui.peDraft);
            showToast('已更新当前套图「' + targetColor + '」规格图');
          }
          ui.uploadingSpecColor = '';
          render();
        });
        t.value = '';
      }
    }

    function onKeyDown(e) {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        if (ui.imgPreview) { ui.imgPreview = null; render(); return; }
        if (ui.dailyPackQrModal) { ui.dailyPackQrModal = null; render(); return; }
        if (ui.noteQrModal) { ui.noteQrModal = null; render(); return; }
        if (ui.mediaDetailModal) { ui.mediaDetailModal = null; render(); return; }
        if (ui.caseDetailModal) { ui.caseDetailModal = null; render(); return; }
        if (ui.peRenamingSetId) { ui.peRenamingSetId = null; render(); return; }
        if (ui.queueModalOpen) { ui.queueModalOpen = false; render(); return; }
        if (ui.taskModal) { stopTaskPolling(); ui.taskModal = null; render(); return; }
        if (ui.quotaOpen) { ui.quotaOpen = false; render(); return; }
      }
      if ((e.metaKey || e.ctrlKey) && String(e.key || '').toLowerCase() === 'k') {
        var cmdFocusEl = container.querySelector('#eaApCommandInput');
        if (cmdFocusEl) {
          e.preventDefault();
          cmdFocusEl.focus();
          return;
        }
      }
      if (e.key === 'Escape' && ui.dashComp && (ui.dashComp.plusOpen || ui.dashComp.swapSlot || ui.dashComp.modeMenuOpen || ui.dashComp.modelMenuOpen)) {
        ui.dashComp.plusOpen = false;
        ui.dashComp.swapSlot = '';
        ui.dashComp.modeMenuOpen = false;
        ui.dashComp.modelMenuOpen = false;
        render();
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey && e.target && e.target.id === 'eaApCommandInput') {
        e.preventDefault();
        var sendBtn = container.querySelector('#eaApCommandSendBtn');
        if (sendBtn && !sendBtn.disabled) sendBtn.click();
        return;
      }
      if (ui.caseDetailModal && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        var tagNm = e.target && e.target.tagName ? String(e.target.tagName).toUpperCase() : '';
        if (tagNm === 'INPUT' || tagNm === 'TEXTAREA') return;
        var kLen = (ui.caseDetailModal.draft && Array.isArray(ui.caseDetailModal.draft.liveMedia) && ui.caseDetailModal.draft.liveMedia.length) || 1;
        if (kLen > 1) {
          e.preventDefault();
          var kDelta = e.key === 'ArrowLeft' ? -1 : 1;
          ui.caseDetailModal.slideIdx = (Number(ui.caseDetailModal.slideIdx || 0) + kDelta + kLen) % kLen;
          render();
          return;
        }
      }
      if (ui.imgPreview && ui.imgPreview.items && ui.imgPreview.items.length > 1) {
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          ui.imgPreview.index = (ui.imgPreview.index - 1 + ui.imgPreview.items.length) % ui.imgPreview.items.length;
          render();
          return;
        }
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          ui.imgPreview.index = (ui.imgPreview.index + 1) % ui.imgPreview.items.length;
          render();
          return;
        }
      }
      if (e.key === 'Enter' && e.target && e.target.id === 'eaRenameSetInput') {
        e.preventDefault();
        commitRenameSet(ui.peDraft, e.target.dataset.renameSetId, e.target.value);
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && e.target && e.target.id === 'eaTaskPromptInput') {
        if (ui.taskModal && !ui.taskModal.task && !ui.taskModal.launching) {
          e.preventDefault();
          dispatchModalTask();
        }
        return;
      }
      if (e.key === 'Enter' && e.target && e.target.id === 'eaMediaTagInput') {
        e.preventDefault();
        var addMtBtn = container.querySelector('#eaMediaAddTagBtn');
        if (addMtBtn) addMtBtn.click();
        return;
      }
      if (e.key === 'Enter' && e.target && e.target.id === 'eaNewSellingInput') {
        e.preventDefault();
        var addBtn = container.querySelector('#eaAddSellingBtn');
        if (addBtn) addBtn.click();
        return;
      }
      if (e.key === 'Enter' && e.target && e.target.id === 'eaAddAudienceTagInput') {
        e.preventDefault();
        var addAudBtn = container.querySelector('#eaAddAudienceTagBtn');
        if (addAudBtn) addAudBtn.click();
        return;
      }
      if (e.key === 'Enter' && e.target && e.target.id === 'eaAddStyleInput') {
        e.preventDefault();
        var addStBtn = container.querySelector('#eaAddStyleBtn');
        if (addStBtn) addStBtn.click();
      }
    }

    function onFocusOut(e) {
      var t = e.target;
      if (t && t.id === 'eaRenameSetInput' && ui.peRenamingSetId) {
        commitRenameSet(ui.peDraft, t.dataset.renameSetId, t.value);
      }
    }

    function clearDragClasses() {
      container.querySelectorAll('.ea-dragging, .ea-drag-over').forEach(function (el) {
        el.classList.remove('ea-dragging');
        el.classList.remove('ea-drag-over');
      });
    }

    function onDragStart(e) {
      var tile = e.target && e.target.closest ? e.target.closest('[data-drag-kind]') : null;
      if (!tile || (!ui.peDraft && !ui.neDraft && !(ui.caseDetailModal && ui.caseDetailModal.draft))) return;
      ui.dragMedia = { kind: tile.dataset.dragKind, fromIdx: Number(tile.dataset.dragIdx) };
      tile.classList.add('ea-dragging');
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        try { e.dataTransfer.setData('text/plain', String(ui.dragMedia.fromIdx)); } catch (_) {}
      }
    }

    function onDragOver(e) {
      if (!ui.dragMedia) return;
      var tile = e.target && e.target.closest ? e.target.closest('[data-drag-kind]') : null;
      if (!tile || tile.dataset.dragKind !== ui.dragMedia.kind) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
      if (Number(tile.dataset.dragIdx) !== ui.dragMedia.fromIdx && !tile.classList.contains('ea-drag-over')) {
        container.querySelectorAll('.ea-drag-over').forEach(function (el) { el.classList.remove('ea-drag-over'); });
        tile.classList.add('ea-drag-over');
      }
    }

    function onDragLeave(e) {
      var tile = e.target && e.target.closest ? e.target.closest('[data-drag-kind]') : null;
      if (tile && (!e.relatedTarget || !tile.contains(e.relatedTarget))) {
        tile.classList.remove('ea-drag-over');
      }
    }

    function onDrop(e) {
      if (!ui.dragMedia) return;
      var tile = e.target && e.target.closest ? e.target.closest('[data-drag-kind]') : null;
      var dragInfo = ui.dragMedia;
      ui.dragMedia = null;
      clearDragClasses();
      if (!tile || tile.dataset.dragKind !== dragInfo.kind) return;
      e.preventDefault();
      var toIdx = Number(tile.dataset.dragIdx);
      if (!Number.isFinite(toIdx) || toIdx === dragInfo.fromIdx) return;
      if (dragInfo.kind === 'case' && ui.caseDetailModal && ui.caseDetailModal.draft && Array.isArray(ui.caseDetailModal.draft.liveMedia)) {
        var movedCase = ui.caseDetailModal.draft.liveMedia.splice(dragInfo.fromIdx, 1)[0];
        ui.caseDetailModal.draft.liveMedia.splice(toIdx, 0, movedCase);
        ui.caseDetailModal.slideIdx = toIdx;
        ui.caseDetailModal.dirty = true;
        showToast('已调整案例配图顺序');
        render();
        return;
      }
      if (dragInfo.kind === 'note' && ui.neDraft && Array.isArray(ui.neDraft.images)) {
        var moved = ui.neDraft.images.splice(dragInfo.fromIdx, 1)[0];
        ui.neDraft.images.splice(toIdx, 0, moved);
        ui.neHeroIdx = toIdx;
        showToast('已调整图文配图顺序');
        render();
        return;
      }
      if (ui.peDraft) {
        reorderDraftMedia(ui.peDraft, dragInfo.kind, dragInfo.fromIdx, toIdx);
      }
    }

    function onDragEnd() {
      ui.dragMedia = null;
      clearDragClasses();
    }

    container.addEventListener('click', onClick);
    container.addEventListener('input', onInput);
    container.addEventListener('change', onChange);
    container.addEventListener('focusout', onFocusOut);
    container.addEventListener('dragstart', onDragStart);
    container.addEventListener('dragover', onDragOver);
    container.addEventListener('dragleave', onDragLeave);
    container.addEventListener('drop', onDrop);
    container.addEventListener('dragend', onDragEnd);
    document.addEventListener('keydown', onKeyDown);

    render();
    loadState();

    // Global instant tooltip for all [title] / [data-tip] buttons & icons (always shows on every hover)
    var gTipEl = null;
    var gTipTarget = null;
    function ensureGlobalTip() {
      if (typeof document === 'undefined' || !document.body) return null;
      if (!gTipEl || !gTipEl.isConnected) {
        gTipEl = document.createElement('div');
        gTipEl.className = 'ea-gtip';
        document.body.appendChild(gTipEl);
      }
      return gTipEl;
    }
    function hideGlobalTip() {
      gTipTarget = null;
      if (gTipEl) gTipEl.classList.remove('show');
    }
    function positionGlobalTip(targetEl, tipText) {
      var tip = ensureGlobalTip();
      if (!tip || !targetEl || !tipText || typeof targetEl.getBoundingClientRect !== 'function') return;
      tip.textContent = tipText;
      tip.style.left = '-9999px';
      tip.style.top = '-9999px';
      tip.classList.add('show');
      var rect = targetEl.getBoundingClientRect();
      var tw = tip.offsetWidth || 120;
      var th = tip.offsetHeight || 28;
      var vw = window.innerWidth || 1280;
      var left = Math.round(rect.left + rect.width / 2 - tw / 2);
      if (left < 8) left = 8;
      if (left + tw > vw - 8) left = Math.max(8, vw - tw - 8);
      var top = Math.round(rect.top - th - 8);
      if (top < 8) top = Math.round(rect.bottom + 8);
      tip.style.left = left + 'px';
      tip.style.top = top + 'px';
    }
    function onGlobalMouseOver(e) {
      var raw = e.target;
      if (!raw || typeof raw.closest !== 'function') return;
      var el = raw.closest('[title],[data-tip]');
      if (!el || !container.contains(el)) { hideGlobalTip(); return; }
      var nativeTitle = el.getAttribute('title');
      if (nativeTitle) {
        el.setAttribute('data-tip', nativeTitle);
        el.removeAttribute('title');
      }
      var tipText = el.getAttribute('data-tip');
      if (!tipText) { hideGlobalTip(); return; }
      gTipTarget = el;
      positionGlobalTip(el, tipText);
    }
    function onGlobalMouseOut(e) {
      if (!gTipTarget) return;
      var rel = e.relatedTarget;
      if (rel && gTipTarget.contains && gTipTarget.contains(rel)) return;
      hideGlobalTip();
    }
    container.addEventListener('mouseover', onGlobalMouseOver);
    container.addEventListener('mouseout', onGlobalMouseOut);
    container.addEventListener('mousedown', hideGlobalTip);
    container.addEventListener('scroll', hideGlobalTip, true);

    // 15s silent auto-refresh (incremental ?since skips re-render when unchanged; also picks up auto-imported Photos shared album tasks)
    var cockpitSilentTimer = setInterval(function () {
      if (ui.taskModal || ui.quotaOpen || ui.apConfirmModal || ui.dailyPackQrModal || ui.noteQrModal || ui.queueModalOpen || ui.mediaImportModal) return;
      if (document.activeElement && (document.activeElement.tagName === 'INPUT' || document.activeElement.tagName === 'TEXTAREA' || document.activeElement.isContentEditable)) return;
      loadState({ silent: true });
    }, 15000);
    if (cockpitSilentTimer && typeof cockpitSilentTimer.unref === 'function') cockpitSilentTimer.unref();

    return function unmount() {
      clearInterval(cockpitSilentTimer);
      stopTaskPolling();
      if (ui.toastTimer) clearTimeout(ui.toastTimer);
      hideGlobalTip();
      if (gTipEl && gTipEl.parentNode) gTipEl.parentNode.removeChild(gTipEl);
      container.removeEventListener('mouseover', onGlobalMouseOver);
      container.removeEventListener('mouseout', onGlobalMouseOut);
      container.removeEventListener('mousedown', hideGlobalTip);
      container.removeEventListener('scroll', hideGlobalTip, true);
      container.removeEventListener('click', onClick);
      container.removeEventListener('input', onInput);
      container.removeEventListener('change', onChange);
      container.removeEventListener('focusout', onFocusOut);
      container.removeEventListener('dragstart', onDragStart);
      container.removeEventListener('dragover', onDragOver);
      container.removeEventListener('dragleave', onDragLeave);
      container.removeEventListener('drop', onDrop);
      container.removeEventListener('dragend', onDragEnd);
      document.removeEventListener('keydown', onKeyDown);
      container.innerHTML = '';
    };
  }

  // Standalone browser preview mount point
  if (typeof window !== 'undefined') {
    window.__EcomAutopilotMount = mountWorkbench;
  }

  // Native DeepSeek Harness ModuleLoader registration (with live embedded DSH session task-flow!)
  if (typeof window !== 'undefined' && window.__ModuleLoader__ && typeof window.__ModuleLoader__.load === 'function') {
    window.__ModuleLoader__.load({
      id: PACKAGE_ID,
      factory: function (require) {
        var module = { exports: {} };
        var exports = module.exports;
        var React = require('react');
        var h = React.createElement;
        var useRef = React.useRef;
        var useState = React.useState;
        var useEffect = React.useEffect;

        var dshServices = { sessions: null, uiWorkspace: null };

        function WorkbenchIcon(props) {
          var size = (props && props.size) || 20;
          return h('svg', {
            width: size,
            height: size,
            viewBox: '0 0 24 24',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 1.7,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
          },
          h('rect', { x: 3, y: 4, width: 18, height: 16, rx: 2 }),
          h('path', { d: 'M8 10h8M8 14h5' }));
        }

        var FIXED_CHAT_VIEW_ARGS = { view: 'chat' };
        var FIXED_EMBED_SLOTS = { slots: { views: FixedChatConversationView } };

        function FixedChatConversationView(props) {
          return props.renderSlot('conversation.session', FIXED_CHAT_VIEW_ARGS);
        }

        function EmbeddedConversationPanel(props) {
          var session = props.useSession ? props.useSession(function (v) { return v; }) : null;
          var conv = props.useConversation ? props.useConversation(function (v) { return v; }) : null;
          var summaryBlank = props.useSessions && props.sessionId
            ? props.useSessions(function (st) {
              return st && st.byId && st.byId[props.sessionId] ? st.byId[props.sessionId].blank : undefined;
            })
            : undefined;
          var isLoading = Boolean(session && session.openState === 'loading');
          var shellPhase = isLoading
            ? 'settling'
            : ((conv && conv.activeTargets && conv.activeTargets.size > 0)
              || (session && !session.blank && !session.awaitingFirstTurn)
              || (session && session.running)
              || Boolean(props.forceActive)
              ? 'active'
              : (session && session.promptAttempted ? 'engaging' : 'blank'));
          var hero = shellPhase === 'blank' && ((session && session.openState === 'open') || summaryBlank === true);
          return props.renderFactorySlot(
            'conversation.content',
            { variant: 'embedded', phase: hero ? 'hero' : shellPhase, hero: hero },
            FIXED_EMBED_SLOTS,
          );
        }

        var MemoizedSessionSlot = React.memo(function MemoizedSessionSlot(props) {
          var SessionProvider = props.SessionProvider;
          var renderSlot = props.renderSlot;
          if (!(SessionProvider && renderSlot && props.reference)) return null;
          return h(SessionEmbedBoundary, { onOpenMain: props.onOpenMain },
            h(SessionProvider, { key: props.slotKey, session: props.reference },
              renderSlot('ecom.autopilot.conversation', { sessionId: props.sessionId, forceActive: true }),
            ),
          );
        }, function (prev, next) {
          return prev.slotKey === next.slotKey
            && prev.reference === next.reference
            && prev.sessionId === next.sessionId
            && prev.SessionProvider === next.SessionProvider
            && prev.renderSlot === next.renderSlot;
        });

        function SessionEmbedBoundary(props) {
          React.Component.call(this, props);
          this.state = { hasError: false, errorMsg: '' };
        }
        SessionEmbedBoundary.prototype = Object.create(React.Component.prototype);
        SessionEmbedBoundary.prototype.constructor = SessionEmbedBoundary;
        SessionEmbedBoundary.getDerivedStateFromError = function (err) {
          return { hasError: true, errorMsg: err && err.message ? err.message : String(err) };
        };
        SessionEmbedBoundary.prototype.render = function () {
          if (this.state.hasError) {
            return h('div', { style: { padding: '24px', textAlign: 'center', color: '#71717a', fontSize: '12px' } },
              h('div', { style: { marginBottom: '10px' } }, '内嵌会话视图暂不可用：' + this.state.errorMsg),
              this.props.onOpenMain
                ? h('button', { type: 'button', className: 'ea-btn primary', onClick: this.props.onOpenMain }, '在主会话打开 ↗')
                : null);
          }
          return this.props.children;
        };

        function LiveSessionModal(props) {
          var live = props.live;
          var SessionProvider = props.SessionProvider;
          var renderSlot = props.renderSlot;
          var task = live.task || {};
          var meta = resolveTaskMeta(live.command, task.contextRefs || {}, null, task.fallbackContext);
          var activeStep = Number(task.stepIndex || 1);
          var hostBoxRef = useRef(null);
          var autoReattachedRef = useRef({});
          var slotKey = String(live.sessionId || '') + ':' + String(live.mountKey || 0);

          // 提取内嵌对话区（排除底部输入框与状态栏）的实际消息流文本，避免底部栏文字误判为“已有执行流”
          function readEmbeddedStreamText() {
            if (!hostBoxRef.current) return '';
            var raw = String(hostBoxRef.current.innerText || '');
            var cutIdx = raw.indexOf('发消息或创建任务');
            var bodyOnly = cutIdx >= 0 ? raw.slice(0, cutIdx) : raw;
            return bodyOnly.replace(/\s+/g, ' ').trim();
          }

          // 仅当内嵌对话区完全空白（DSH 首次水合延迟）时才静默重连 1 次；
          // 若已出现「深度求索中」说明会话已连接且正在流式输出，绝不销毁重挂打断流！
          useEffect(function () {
            if (!live.sessionId || !live.reference || live.launching || !props.onReattach) return undefined;
            if (autoReattachedRef.current[live.sessionId]) return undefined;
            var checkTimer = setTimeout(function () {
              if (!hostBoxRef.current || autoReattachedRef.current[live.sessionId]) return;
              var streamText = readEmbeddedStreamText();
              if (!streamText) {
                autoReattachedRef.current[live.sessionId] = true;
                props.onReattach(live.sessionId);
              }
            }, 2500);
            return function () { clearTimeout(checkTimer); };
          }, [live.sessionId, live.reference, live.launching, live.mountKey, props.onReattach]);

          // 自动展开折叠的「深度求索中 / 深度思考中」手风琴（同一节点只点 1 次，严禁反复点击导致刚展开又被关回！）
          useEffect(function () {
            if (!live.sessionId || !live.reference || live.launching) return undefined;
            var userTouched = false;
            var clickedEls = new WeakSet();
            var onUserClick = function (ev) {
              if (ev && ev.isTrusted) userTouched = true;
            };
            var boxEl = hostBoxRef.current;
            if (boxEl) boxEl.addEventListener('pointerdown', onUserClick, true);
            var tries = 0;
            var timer = setInterval(function () {
              tries += 1;
              if (userTouched || tries > 30 || !hostBoxRef.current) {
                clearInterval(timer);
                return;
              }
              try {
                var streamText = readEmbeddedStreamText();
                if (streamText.length > 160 && !/^(?:深度求索中|深度思考中|思考中|\s|\.)*$/.test(streamText)) {
                  clearInterval(timer);
                  return;
                }
                var reLabel = /^(深度求索中|深度思考中|思考中|已深度思考|已思考|思考过程)/;
                var clickTarget = null;
                var interactiveNodes = hostBoxRef.current.querySelectorAll('button, [role="button"], summary, [aria-expanded]');
                for (var i = 0; i < interactiveNodes.length; i += 1) {
                  var el = interactiveNodes[i];
                  if (el.offsetParent === null || clickedEls.has(el)) continue;
                  var txt = String(el.textContent || '').replace(/\s+/g, ' ').trim();
                  if (reLabel.test(txt) && txt.length <= 28) {
                    if (el.getAttribute('aria-expanded') === 'true') {
                      clearInterval(timer);
                      return;
                    }
                    clickTarget = el;
                    break;
                  }
                }
                if (!clickTarget) {
                  var leafNodes = hostBoxRef.current.querySelectorAll('span, p, div');
                  for (var j = leafNodes.length - 1; j >= 0; j -= 1) {
                    var lf = leafNodes[j];
                    if (lf.offsetParent === null || lf.children.length > 1 || clickedEls.has(lf)) continue;
                    var ltxt = String(lf.textContent || '').replace(/\s+/g, ' ').trim();
                    if (reLabel.test(ltxt) && ltxt.length <= 24) {
                      clickTarget = lf;
                      break;
                    }
                  }
                }
                if (clickTarget) {
                  clickedEls.add(clickTarget);
                  if (typeof clickTarget.click === 'function') clickTarget.click();
                  else clickTarget.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
                  clearInterval(timer);
                }
              } catch (_) {}
            }, 900);
            return function () {
              clearInterval(timer);
              if (boxEl) boxEl.removeEventListener('pointerdown', onUserClick, true);
            };
          }, [live.sessionId, live.reference, live.launching, live.mountKey]);

          var statusText = live.launching
            ? '正在启动 Agent 会话…'
            : task.status === 'done'
              ? '✓ 执行完成'
              : task.status === 'waiting_auth'
                ? '等待人工验证'
                : task.status === 'failed'
                  ? '执行失败'
                  : 'Agent 执行中';
          var statusColor = task.status === 'done' ? '#047857'
            : task.status === 'waiting_auth' ? '#b45309'
              : task.status === 'failed' ? '#be123c'
                : '#4338ca';

          useEffect(function () {
            function onEsc(ev) {
              if (ev.isComposing || ev.keyCode === 229) return;
              if (ev.key === 'Escape') props.onClose();
            }
            document.addEventListener('keydown', onEsc);
            return function () { document.removeEventListener('keydown', onEsc); };
          }, [props.onClose]);

          return h('div', {
            className: 'ea-backdrop',
            style: { zIndex: 60 },
            onClick: function (e) { if (e.target === e.currentTarget) props.onClose(); },
          },
          h('div', { className: 'ea-modal wide' },
            // Modal Header
            h('div', { className: 'ea-modal-head', style: { padding: '14px 24px' } },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 } },
                h('span', { className: 'ea-modal-title' }, live.heading || '执行任务'),
                h('span', { className: 'ea-meta-cmd ea-mono' }, meta.cmd),
                h('span', { style: { fontSize: '12px', fontWeight: 600, color: statusColor } }, statusText),
              ),
              h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 } },
                live.sessionId && props.onReattach
                  ? h('button', {
                    type: 'button',
                    className: 'ea-btn xs',
                    title: '重新拉取当前会话实时流',
                    onClick: function () { props.onReattach(live.sessionId); },
                  }, '刷新')
                  : null,
                live.sessionId && dshServices.uiWorkspace
                  ? h('button', {
                    type: 'button',
                    className: 'ea-btn xs',
                    onClick: function () { props.onOpenMain(live.sessionId); },
                  }, '在主会话打开 ↗')
                  : null,
                h('button', {
                  type: 'button',
                  className: 'ea-btn ghost xs',
                  title: '关闭 (Esc)',
                  onClick: props.onClose,
                }, '✕'),
              ),
            ),

            // Single-row compact step rail (frees vertical space for native DSH conversation)
            h('div', { className: 'ea-live-rail' },
              meta.steps.map(function (st, idx) {
                var done = task.status === 'done' || idx < activeStep;
                var active = (task.status === 'pending' || task.status === 'running' || task.status === 'waiting_auth') && idx === activeStep;
                return h('span', { key: idx, className: 'ea-live-step ' + (done ? 'done' : active ? 'active' : '') },
                  h('span', { className: 'ea-step-num' }, done ? '✓' : String(idx + 1)),
                  h('span', null, st),
                );
              }),
            ),
            (live.error || task.status === 'waiting_auth')
              ? h('div', { style: { padding: '10px 24px', display: 'flex', flexDirection: 'column', gap: '10px', flexShrink: 0, background: '#fafafa', borderBottom: '1px solid #f4f4f5' } },
                live.error
                  ? h('div', { className: 'ea-box err', style: { padding: '8px 12px' } }, live.error)
                  : null,
                task.status === 'waiting_auth'
                  ? h('div', { className: 'ea-auth-card', style: { padding: '10px 12px' } },
                    h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' } },
                      h('span', { style: { fontWeight: 600, color: '#92400e' } }, (task.authPrompt && task.authPrompt.reason) || task.error || '当前站点需要登录，请扫码或打开登录链接'),
                      h('button', { type: 'button', className: 'ea-btn primary xs', onClick: props.onResume }, '我已登录，继续执行'),
                    ),
                    (task.authPrompt && (task.authPrompt.authImage || task.authPrompt.authUrl))
                      ? h('div', { className: 'ea-auth-grid' },
                        task.authPrompt.authImage
                          ? h('a', { href: DEFAULT_API_BASE + '/media/' + encodeURIComponent(task.authPrompt.authImage), target: '_blank', rel: 'noopener noreferrer' },
                            h('img', { src: DEFAULT_API_BASE + '/media/' + encodeURIComponent(task.authPrompt.authImage), className: 'ea-auth-qr', alt: '登录二维码' }))
                          : null,
                        task.authPrompt.authUrl
                          ? h('a', { className: 'ea-auth-link ea-mono', href: task.authPrompt.authUrl, target: '_blank', rel: 'noopener noreferrer' }, task.authPrompt.authUrl + ' ↗')
                          : null,
                      )
                      : null,
                  )
                  : null,
              )
              : null,

            // Always-visible live execution stream & failure diagnostics (never blank!)
            ((Array.isArray(task.logs) && task.logs.length > 0) || task.error)
              ? h('div', {
                style: {
                  padding: '10px 24px',
                  background: '#18181b',
                  color: '#e4e4e7',
                  fontSize: '11.5px',
                  lineHeight: 1.55,
                  maxHeight: '140px',
                  overflowY: 'auto',
                  flexShrink: 0,
                  borderBottom: '1px solid #27272a',
                  fontFamily: 'ui-monospace,SFMono-Regular,Menlo,monospace',
                },
              },
              (Array.isArray(task.logs) ? task.logs.slice(-8) : []).map(function (lg, idx) {
                var rawTs = String(lg && lg.ts || '').trim();
                var dObj = rawTs ? new Date(rawTs) : null;
                var ts = (dObj && !isNaN(dObj.getTime()))
                  ? (String(dObj.getHours()).padStart(2, '0') + ':' + String(dObj.getMinutes()).padStart(2, '0') + ':' + String(dObj.getSeconds()).padStart(2, '0'))
                  : rawTs.slice(11, 19);
                return h('div', { key: idx, style: { display: 'flex', gap: '8px' } },
                  h('span', { style: { color: '#71717a', flexShrink: 0 } }, ts || '•'),
                  h('span', null, String(lg && lg.msg || '')),
                );
              }),
              task.error
                ? h('div', { style: { color: '#fda4af', marginTop: '4px' } }, '⚠ 触发原因：' + String(task.error))
                : null,
              )
              : null,

            // Embedded Native DeepSeek Harness Session Task-Flow Window (memoized so task polling never resets live stream!)
            h('div', { className: 'ea-session-shell' },
              live.launching || !live.reference
                ? h('div', { className: 'ea-empty', style: { padding: '48px 20px' } },
                  live.error ? '会话启动失败，请检查 DeepSeek Harness 模型配置' : '正在连接 DeepSeek Harness 会话任务流…')
                : SessionProvider && renderSlot
                  ? h('div', { ref: hostBoxRef, className: 'ea-session-host' },
                    h(MemoizedSessionSlot, {
                      slotKey: slotKey,
                      sessionId: live.sessionId,
                      reference: live.reference,
                      SessionProvider: SessionProvider,
                      renderSlot: renderSlot,
                      onOpenMain: live.sessionId && dshServices.uiWorkspace ? function () { props.onOpenMain(live.sessionId); } : null,
                    }),
                  )
                  : h('div', { className: 'ea-empty', style: { padding: '48px 20px' } }, '内嵌对话槽不可用，请点击右上角「在主会话打开 ↗」'),
            ),

            // Completion Footer (when task writeback finishes)
            task.status === 'done'
              ? h('div', {
                style: {
                  padding: '12px 20px',
                  borderTop: '1px solid #e4e4e7',
                  background: '#fff',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '12px',
                  flexShrink: 0,
                },
              },
              h('span', { style: { color: '#047857', fontWeight: 500 } },
                live.command === 'generate_image' ? '✓ 已自动存为副卡并加入发布台' : '✓ 任务回写完成'),
              h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
                (task.resultLines && task.resultLines[0] && task.resultLines[0].profileId)
                  ? h('button', {
                    type: 'button',
                    className: 'ea-btn xs',
                    onClick: function () {
                      var pid = task.resultLines[0].profileId;
                      props.onClose();
                      if (live.onOpenProfile) live.onOpenProfile(pid);
                    },
                  }, '查看详情 →')
                  : null,
                h('button', {
                  type: 'button',
                  className: 'ea-btn primary xs',
                  onClick: function () {
                    var target = live.command === 'generate_image' ? 'launch' : 'race';
                    props.onClose();
                    if (live.onNavigateTab) live.onNavigateTab(target);
                  },
                }, live.command === 'generate_image' ? '前往发布台 →' : '查看赛马榜 →'),
              ))
              : null,
          ));
        }

        function App(slotProps) {
          var hostRef = useRef(null);
          var liveRef = useRef(null);
          var _liveState = useState(null);
          var liveModal = _liveState[0];
          var setLiveModal = _liveState[1];
          liveRef.current = liveModal;

          function releaseCurrentRef(prev) {
            if (prev && prev.reference && typeof prev.reference.release === 'function') {
              try { prev.reference.release(); } catch (_) {}
            }
          }

          function closeLiveModal() {
            var closingSpec = liveRef.current;
            setLiveModal(function (prev) {
              releaseCurrentRef(prev);
              return null;
            });
            if (closingSpec) {
              if (typeof closingSpec.onClose === 'function') closingSpec.onClose();
              else if (typeof closingSpec.onStateChange === 'function') closingSpec.onStateChange();
            }
          }

          async function attachSession(sessionId) {
            var sessions = dshServices.sessions;
            if (!sessions) throw new Error('DeepSeek Harness 会话服务未就绪');
            var reference = sessions.retain(sessionId, { source: 'ecom-autopilot-modal' });
            await reference.ready;
            return reference;
          }

          // Poll backend AgentTask (or profile sceneImages for wizard Agent fallback) so status & underlying modal stay synced in real time
          useEffect(function () {
            if (!liveModal || !liveModal.task || !liveModal.task.taskId) return undefined;
            if (liveModal.isWizardFallback && liveModal.wizardWatch) {
              var watchPid = liveModal.wizardWatch.profileId;
              var baseSig = liveModal.wizardWatch.baselineSig;
              var wizTimer = setInterval(function () {
                fetch(DEFAULT_API_BASE + '/state', { cache: 'no-store' })
                  .then(function (r) { return r.json(); })
                  .then(function (json) {
                    if (!json || !json.ok || !json.data || !Array.isArray(json.data.baseProfiles)) return;
                    var prof = json.data.baseProfiles.find(function (p) { return p && p.id === watchPid; }) || json.data.baseProfiles[0];
                    if (!prof || !Array.isArray(prof.sceneImages)) return;
                    var curSig = JSON.stringify(prof.sceneImages.map(function (s) {
                      return {
                        id: s && s.id,
                        topic: s && s.topic,
                        vars: (Array.isArray(s && s.variants) ? s.variants : []).map(function (v) {
                          return [
                            v && v.id,
                            v && v.productCard && v.productCard.title,
                            v && v.graphicNote && v.graphicNote.title,
                            v && v.graphicNote && v.graphicNote.body,
                            v && v.shortVideo && v.shortVideo.title,
                            v && v.shortVideo && v.shortVideo.script,
                            v && v.updatedAt,
                          ];
                        }),
                      };
                    }));
                    if (curSig && curSig !== baseSig) {
                      baseSig = curSig;
                      setLiveModal(function (prev) {
                        if (!prev || !prev.isWizardFallback) return prev;
                        if (prev.onStateChange) prev.onStateChange();
                        return Object.assign({}, prev, {
                          task: Object.assign({}, prev.task, { status: 'done', stepIndex: 3 }),
                        });
                      });
                    }
                  })
                  .catch(function () {});
              }, 1800);
              return function () { clearInterval(wizTimer); };
            }
            var taskId = liveModal.task.taskId;
            var timer = setInterval(function () {
              fetch(DEFAULT_API_BASE + '/tasks/' + encodeURIComponent(taskId), { cache: 'no-store' })
                .then(function (r) { return r.json(); })
                .then(function (json) {
                  if (!json || !json.ok || !json.data) return;
                  var fresh = json.data;
                  setLiveModal(function (prev) {
                    if (!prev || !prev.task || prev.task.taskId !== taskId) return prev;
                    if (prev.task.updatedAt === fresh.updatedAt && prev.task.status === fresh.status) return prev;
                    if (prev.onStateChange) prev.onStateChange();
                    return Object.assign({}, prev, { task: fresh });
                  });
                })
                .catch(function () {});
            }, 1500);
            return function () { clearInterval(timer); };
          }, [liveModal && liveModal.task && liveModal.task.taskId]);

          // Release session reference on unmount
          useEffect(function () {
            return function () { releaseCurrentRef(liveRef.current); };
          }, []);

          useEffect(function () {
            if (!hostRef.current) return undefined;
            var dshBridge = {
              canRunAgent: function () { return Boolean(dshServices.sessions); },
              launchTaskSession: async function (spec) {
                var sessions = dshServices.sessions;
                if (!sessions) throw new Error('DeepSeek Harness 会话服务未就绪');

                setLiveModal(function (prev) {
                  releaseCurrentRef(prev);
                  return Object.assign({}, spec, { launching: true, sessionId: '', reference: null, error: '' });
                });

                var sessionId;
                var wantCleanSession = Boolean(spec && (spec.cleanSession || spec.command === 'edit_product_video'));
                if (wantCleanSession) {
                  sessionId = await sessions.create({});
                } else {
                  try {
                    sessionId = await sessions.create({ agentPreset: 'ecom-autopilot' });
                  } catch (_) {
                    sessionId = await sessions.create({});
                  }
                }

                try {
                  var title = '电商自运营 · ' + (spec.heading || spec.command);
                  if (sessions.manager && typeof sessions.manager.rename === 'function') {
                    await sessions.manager.rename(sessionId, title);
                  }
                } catch (_) {}

                var reference = await attachSession(sessionId);

                // Persist sessionId on AgentTask (skip for lightweight wizard fallback sessions)
                if (!spec.isWizardFallback) {
                  fetch(DEFAULT_API_BASE + '/tasks/' + encodeURIComponent(spec.task.taskId) + '/session', {
                    method: 'PATCH',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ sessionId: sessionId }),
                  }).then(function (r) { return r.json(); }).then(function (json) {
                    if (json && json.ok && json.data) {
                      setLiveModal(function (prev) {
                        return prev ? Object.assign({}, prev, { task: json.data }) : prev;
                      });
                      if (spec.onStateChange) spec.onStateChange();
                    }
                  }).catch(function () {});
                }

                // Wake up the DeepSeek Harness Agent BEFORE mounting the embedded conversation slot
                // (avoids DSH slot rendering empty on 0-message brand-new session before prompt arrives)
                var promptErr = '';
                try {
                  var promptRes = await reference.binding.session.prompt([{ type: 'text', text: spec.agentPrompt }], 'queue');
                  if (promptRes && promptRes.ok === false) {
                    var msg = promptRes.error ? (promptRes.error.message || promptRes.error.code) : '发送任务指令失败';
                    promptErr = '指令下发失败：' + msg;
                  }
                } catch (pErr) {
                  promptErr = '指令下发失败：' + (pErr && pErr.message ? pErr.message : String(pErr));
                }
                await new Promise(function (r) { setTimeout(r, 380); });

                // 新建空白会话发完首条 prompt 后重新 retain 一次，确保内嵌对话槽直接拿到已水合的非空实时流
                var finalRef = reference;
                if (!promptErr) {
                  try {
                    var hydratedRef = await attachSession(sessionId);
                    if (hydratedRef && hydratedRef !== reference) {
                      try { if (typeof reference.release === 'function') reference.release(); } catch (_) {}
                      finalRef = hydratedRef;
                    }
                  } catch (_) {}
                }

                setLiveModal(function (prev) {
                  return prev
                    ? Object.assign({}, prev, {
                      launching: false,
                      sessionId: sessionId,
                      reference: finalRef,
                      mountKey: Date.now(),
                      error: promptErr || prev.error || '',
                    })
                    : prev;
                });
              },
              openExistingSessionModal: async function (spec) {
                setLiveModal(function (prev) {
                  releaseCurrentRef(prev);
                  return Object.assign({}, spec, { launching: true, sessionId: spec.task.sessionId, reference: null, mountKey: Date.now(), error: '' });
                });
                try {
                  var reference = await attachSession(spec.task.sessionId);
                  setLiveModal(function (prev) {
                    return prev ? Object.assign({}, prev, { launching: false, reference: reference, mountKey: Date.now() }) : prev;
                  });
                } catch (err) {
                  setLiveModal(function (prev) {
                    return prev ? Object.assign({}, prev, { launching: false, error: err && err.message ? err.message : String(err) }) : prev;
                  });
                }
              },
              openMainSession: function (sessionId) {
                if (sessionId) handleOpenInMain(sessionId);
              },
              cancelSession: function (sessionId) {
                if (!sessionId) return;
                if (liveRef.current && liveRef.current.sessionId === sessionId) {
                  try {
                    var sess = liveRef.current.reference && liveRef.current.reference.binding && liveRef.current.reference.binding.session;
                    if (sess && typeof sess.abort === 'function') sess.abort();
                    else if (sess && typeof sess.cancel === 'function') sess.cancel();
                  } catch (_) {}
                  closeLiveModal();
                }
                var sessions = dshServices.sessions;
                if (sessions) {
                  try {
                    if (typeof sessions.abort === 'function') sessions.abort(sessionId);
                    else if (sessions.manager && typeof sessions.manager.abort === 'function') sessions.manager.abort(sessionId);
                    else if (sessions.manager && typeof sessions.manager.cancel === 'function') sessions.manager.cancel(sessionId);
                  } catch (_) {}
                }
              },
            };

            return mountWorkbench(hostRef.current, { apiBase: DEFAULT_API_BASE, dshBridge: dshBridge });
          }, []);

          function handleResumeLive() {
            if (!liveModal || !liveModal.task) return;
            var taskId = liveModal.task.taskId;
            fetch(DEFAULT_API_BASE + '/tasks/' + encodeURIComponent(taskId) + '/resume', { method: 'POST' })
              .then(function (r) { return r.json(); })
              .then(function (json) {
                if (json && json.ok && json.data) {
                  setLiveModal(function (prev) { return prev ? Object.assign({}, prev, { task: json.data }) : prev; });
                }
                if (liveModal.reference && liveModal.reference.binding && liveModal.reference.binding.session) {
                  return liveModal.reference.binding.session.prompt([{
                    type: 'text',
                    text: '用户已在 Ego (Lite) 完成登录/滑块验证，请调用 `get_pending_tasks` 从断点继续执行任务 ' + taskId + '（跳过已发布条目）。',
                  }], 'queue');
                }
                return null;
              })
              .catch(function () {});
          }

          function handleOpenInMain(sessionId) {
            closeLiveModal();
            if (dshServices.uiWorkspace && typeof dshServices.uiWorkspace.openSession === 'function') {
              dshServices.uiWorkspace.openSession(sessionId);
            }
          }

          async function handleReattachLive(sessionId) {
            if (!sessionId) return;
            setLiveModal(function (prev) {
              if (!prev) return prev;
              releaseCurrentRef(prev);
              return Object.assign({}, prev, { launching: true, reference: null, error: '' });
            });
            try {
              var nextRef = await attachSession(sessionId);
              setLiveModal(function (prev) {
                return prev ? Object.assign({}, prev, { launching: false, reference: nextRef, mountKey: Date.now() }) : prev;
              });
            } catch (err) {
              setLiveModal(function (prev) {
                return prev ? Object.assign({}, prev, { launching: false, error: err && err.message ? err.message : String(err) }) : prev;
              });
            }
          }

          return h('div', { style: { width: '100%', height: '100%', position: 'relative' } },
            h('div', { ref: hostRef, style: { width: '100%', height: '100%' } }),
            liveModal
              ? h(LiveSessionModal, {
                live: liveModal,
                SessionProvider: slotProps && slotProps.SessionProvider,
                renderSlot: slotProps && slotProps.renderSlot,
                onClose: closeLiveModal,
                onResume: handleResumeLive,
                onOpenMain: handleOpenInMain,
                onReattach: handleReattachLive,
              })
              : null,
          );
        }

        exports.name = PACKAGE_ID;
        exports.inject = ['slots'];
        exports.apply = function apply(ctx) {
          injectStyle();
          if (typeof ctx.inject === 'function') {
            try {
              ctx.inject(['sessions'], function (scoped) {
                dshServices.sessions = scoped.sessions;
                return function () { if (dshServices.sessions === scoped.sessions) dshServices.sessions = null; };
              });
            } catch (_) {}
            try {
              ctx.inject(['uiWorkspace'], function (scoped) {
                dshServices.uiWorkspace = scoped.uiWorkspace;
                return function () { if (dshServices.uiWorkspace === scoped.uiWorkspace) dshServices.uiWorkspace = null; };
              });
            } catch (_) {}
          }

          ctx.slots.inject('main', function () {
            return ctx.slots.register(
              {
                name: 'main',
                key: PANEL_ID,
                children: {
                  'ecom.autopilot.conversation': { kind: 'single', scope: 'session' },
                },
              },
              App,
            );
          });
          ctx.slots.inject('ecom.autopilot.conversation', function () {
            return ctx.slots.register(
              { name: 'ecom.autopilot.conversation' },
              EmbeddedConversationPanel,
            );
          });
          ctx.slots.inject('sidebar.panellist', function () {
            return ctx.slots.register(
              { name: 'sidebar.panellist', id: PANEL_ID, order: 1, label: PANEL_LABEL },
              WorkbenchIcon,
            );
          });
        };
        return module.exports;
      },
    });
  }
})();

/* Settings lists share the existing routing and native credential storage. */
function mountProcessingLibrary(updatePanels) {
  const form = document.querySelector('#settings-form');
  const panel = document.querySelector('[data-settings-panel="processing"]');
  const legacy = document.createElement('div');
  legacy.hidden = true;
  legacy.id = 'processing-legacy-controls';
  const prompt = panel.querySelector('.processing-prompt');
  while (panel.firstElementChild !== prompt) legacy.append(panel.firstElementChild);
  panel.prepend(legacy);
  const library = document.createElement('div');
  library.id = 'processing-library';
  legacy.after(library);
  const tools = effectiveProcessingTools(processingSelection(state.settings));
  let asrProfiles = structuredClone(state.settings.asrProfiles || [{
    id: 'asr-legacy', name: tools.transcription === 'custom' ? ({qwen:'Qwen API',doubao:'豆包 API',custom:'自配转写模型'}[state.settings.asrProvider] || '音频转写') : PROCESSING_TOOLS[tools.transcription],
    tool: tools.transcription, provider: state.settings.asrProvider,
    config: Object.fromEntries(ASR_PROFILE_FIELDS.map(key => [key, state.settings[key]])),
    credentialId: ''
  }]);
  let summaryTools = structuredClone(state.settings.summaryToolProfiles ||
    (tools.summary === 'custom' ? [] : [{ id: `tool-${tools.summary}`, tool: tools.summary, name: PROCESSING_TOOLS[tools.summary] }]));
  if (!state.settings.summaryToolProfiles && state.settings.reuseAsrConnection && tools.summary === 'custom') {
    summaryTools.push({ id: 'summary-reused-asr', name: state.settings.reusedSummaryModel || '复用转写接口', tool: 'custom', reuse: true, config: { reusedSummaryModel: state.settings.reusedSummaryModel } });
  }
  let asrActive = state.settings.activeAsrProfileId || asrProfiles[0]?.id || '';
  let summaryActive = state.settings.activeSummaryEntryId || (tools.summary === 'custom'
    ? summaryTools.find(p => p.reuse)?.id || state.settings.activeSummaryModelId || state.summaryModelDrafts.find(m => m.enabled)?.id || ''
    : summaryTools[0]?.id || '');
  const dialog = document.createElement('dialog');
  dialog.className = 'dialog model-editor-dialog';
  dialog.id = 'processing-profile-dialog';
  dialog.innerHTML = `<form id="processing-profile-form">
    <button type="button" class="dialog-close" aria-label="关闭">×</button>
    <h2 id="profile-title">添加工具</h2>
    <label>名称<input id="profile-name" maxlength="80" required /></label>
    <label>工具或接口<select id="profile-provider"></select></label>
    <div id="profile-fields"></div>
    <p id="profile-error" class="code-status" role="status"></p>
    <div class="model-editor-actions"><button type="button" id="profile-cancel" class="secondary-button">取消</button><button class="primary-button" type="submit">完成</button></div>
  </form>`;
  document.querySelector('#processing-profile-dialog')?.remove();
  document.body.append(dialog);
  let kind = 'asr', editing = null;
  const defaults = state.settings;
  let busy = false;
  const providerOptions = (stage) => stage === 'asr'
    ? [['qwen','Qwen API'], ['doubao','豆包 API'], ['custom','OpenAI 兼容'], ['local_qwen','本地 Qwen3-ASR（macOS）'], ['doubao-cli','豆包工作'], ['workbuddy','WorkBuddy']]
    : [['custom','自配模型 API'], ['doubao-cli','豆包工作'], ['workbuddy','WorkBuddy']];
  const field = (key, label, value, type = 'text') => `<label>${label}<input data-profile-field="${key}" type="${type}" value="${esc(value || '')}" ${type === 'password' ? 'autocomplete="new-password" placeholder="已保存则留空"' : 'required'} /></label>`;
  function fields(config = {}) {
    const provider = $('#profile-provider').value;
    let html = '';
    if (kind === 'asr') {
      const spec = {
        qwen: [['qwenAsrEndpoint','接口地址','url'], ['qwenAsrModel','模型 ID']],
        doubao: [['doubaoAsrEndpoint','接口地址','url'], ['doubaoAsrResourceId','Resource ID']],
        custom: [['customAsrEndpoint','接口地址','url'], ['customAsrModel','模型 ID']]
      }[provider];
      if (spec) html = spec.map(([key,label,type]) => field(key,label,config[key] ?? defaults[key],type)).join('') + field('apiKey','API Key','','password');
      if (provider === 'local_qwen') html = `<label>本地模型<select data-profile-field="localQwenModel"><option value="Qwen/Qwen3-ASR-0.6B">Qwen3-ASR 0.6B</option><option value="Qwen/Qwen3-ASR-1.7B" ${config.localQwenModel?.endsWith('1.7B') ? 'selected' : ''}>Qwen3-ASR 1.7B</option></select></label>`;
    }
    if (kind === 'summary' && provider === 'custom') html = '<p class="field-hint">点击“完成”继续填写模型接口和 API Key。</p>';
    if (kind === 'summary' && editing?.reuse) html = field('reusedSummaryModel','总结模型 ID', config.reusedSummaryModel);
    if (['doubao-cli','workbuddy'].includes(provider)) html = '<p class="field-hint">添加后点击列表中的“连接”，完成本地工具安装、登录和连接测试。</p>';
    $('#profile-fields').innerHTML = html;
  }
  function open(stage, item = null) {
    kind = stage; editing = item;
    $('#profile-title').textContent = `${item ? '编辑' : '添加'}${stage === 'asr' ? '转写工具' : '总结工具'}`;
    $('#profile-name').value = item?.name || '';
    $('#profile-provider').innerHTML = providerOptions(stage).map(([id,label]) => `<option value="${id}">${label}</option>`).join('');
    $('#profile-provider').value = item ? (item.tool === 'custom' ? item.provider || 'custom' : item.tool) : 'custom';
    $('#profile-provider').disabled = Boolean(item?.reuse);
    fields(item?.config);
    $('#profile-error').textContent = '';
    dialog.showModal();
  }
  $('#profile-provider').addEventListener('change', () => fields());
  dialog.querySelector('.dialog-close').onclick = () => dialog.close();
  $('#profile-cancel').onclick = () => dialog.close();
  function selectionPatch() {
    const active = asrProfiles.find(p => p.id === asrActive);
    const summary = summaryTools.find(p => p.id === summaryActive);
    const model = summaryModelById(summaryActive);
    if (model) model.enabled = true;
    return {
      asrProfiles, summaryToolProfiles: summaryTools,
      activeAsrProfileId: asrActive, activeSummaryEntryId: summaryActive,
      activeSummaryModelId: summary ? state.settings.activeSummaryModelId : summaryActive,
      summaryModels: snapshotSummaryModels(),
      reuseAsrConnection: Boolean(summary?.reuse),
      ...(summary?.reuse ? summary.config : {}),
      processingMode: 'separate', transcriptionTool: active?.tool || tools.transcription,
      summaryTool: summary?.tool || 'custom',
      ...(active ? { ...active.config, asrProvider: active.provider || 'custom', activeAsrCredentialId: active.credentialId || '' } : {})
    };
  }
  async function persist() {
    state.settings = await send('update-settings', { settings: selectionPatch() });
    const selection = processingSelection(state.settings);
    form.querySelector('input[name="processing-mode"][value="separate"]').checked = true;
    $('#transcription-tool').value = selection.transcriptionTool;
    $('#summary-tool').value = selection.summaryTool;
    $('#reuse-asr-connection').checked = state.settings.reuseAsrConnection;
    $('#reused-summary-model').value = state.settings.reusedSummaryModel || '';
    $('#asr-provider').value = state.settings.asrProvider;
    for (const key of ASR_PROFILE_FIELDS) {
      const control = document.getElementById(key.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`));
      if (control) control.value = state.settings[key] || '';
    }
    updatePanels(); render();
  }
  async function mutate(change) {
    if (busy) return;
    busy = true;
    const previous = [structuredClone(asrProfiles), structuredClone(summaryTools), asrActive, summaryActive];
    try { change(); await persist(); }
    catch (error) { [asrProfiles, summaryTools, asrActive, summaryActive] = previous; render(); notify(error.message); }
    finally { busy = false; }
  }
  $('#processing-profile-form').onsubmit = async event => {
    event.preventDefault();
    const button = event.submitter;
    button.disabled = true;
    try {
      const provider = $('#profile-provider').value;
      if (!editing && entries(kind).length >= 20) throw new Error('每组最多添加 20 个工具');
      if (kind === 'summary' && provider === 'custom' && !editing?.reuse) {
        const name = $('#profile-name').value.trim();
        dialog.close(); openSummaryModelEditor();
        $('#summary-model-name').value = name;
        return;
      }
      const id = editing?.id || `${kind}-${crypto.randomUUID()}`;
      const config = { ...(editing?.config || {}) };
      let apiKey = '';
      $$('[data-profile-field]', dialog).forEach(input => {
        if (input.dataset.profileField === 'apiKey') apiKey = input.value.trim();
        else config[input.dataset.profileField] = input.value.trim();
      });
      const item = { id, name: $('#profile-name').value.trim(), tool: ['qwen','doubao','custom'].includes(provider) ? 'custom' : provider, provider, config,
        credentialId: editing?.credentialId || '', ...(editing?.reuse ? { reuse: true } : {}) };
      if (editing && editing.provider !== provider) item.credentialId = id;
      if (!item.name) throw new Error('请输入名称');
      for (const [key,value] of Object.entries(config)) {
        if (!key.endsWith('Endpoint') || !value) continue;
        const url = new URL(value);
        if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error('接口须为 HTTPS 地址，且不能包含凭据、查询参数或片段');
      }
      if (apiKey || (!editing && kind === 'asr' && item.tool === 'custom')) {
        item.credentialId = id;
      }
      const previousSettings = structuredClone(state.settings);
      const previous = [structuredClone(asrProfiles), structuredClone(summaryTools), asrActive, summaryActive];
      const list = kind === 'asr' ? asrProfiles : summaryTools;
      const index = list.findIndex(p => p.id === id);
      if (index < 0) list.push(item); else list[index] = item;
      if (kind === 'asr' && !asrActive) asrActive = id;
      if (kind === 'summary' && !summaryActive) summaryActive = id;
      try {
        await persist();
        if (apiKey) await send('save-summary-model-credential', { modelId: id, apiKey });
      }
      catch (error) {
        [asrProfiles, summaryTools, asrActive, summaryActive] = previous;
        state.settings = await send('update-settings', { settings: previousSettings });
        await persist();
        throw error;
      }
      dialog.close();
    } catch (error) { $('#profile-error').textContent = error.message; }
    finally { button.disabled = false; }
  };
  function entries(stage) {
    if (stage === 'asr') return asrProfiles;
    const models = state.summaryModelDrafts.filter(model => {
      const preset = SUMMARY_PROVIDER_DEFAULTS[model.provider];
      const names = [summaryProviderMeta(model.provider).label, {qwen:'通义千问',glm:'智谱 GLM'}[model.provider]];
      const untouchedPreset = model.id === `summary-${model.provider}`
        && names.includes(model.name)
        && model.endpoint === preset?.endpoint && model.model === preset?.model;
      return !untouchedPreset || model.enabled || state.summaryModelCredentialStatus[model.id];
    });
    const rows = [...summaryTools, ...models.map(m => ({ ...m, tool: 'custom', api: true }))];
    const order = state.settings.summaryEntryOrder || [];
    return rows.sort((a,b) => (order.indexOf(a.id) < 0 ? order.length : order.indexOf(a.id)) - (order.indexOf(b.id) < 0 ? order.length : order.indexOf(b.id)));
  }
  function render() {
    library.innerHTML = ['asr','summary'].map(stage => {
      const active = stage === 'asr' ? asrActive : summaryActive;
      const rows = entries(stage);
      return `<section class="processing-library-section" data-stage="${stage}">
        <div class="settings-section-heading"><h3>${stage === 'asr' ? '音频转写' : 'AI 总结'}</h3><button type="button" class="mini-button" data-profile-add="${stage}">＋ 添加</button></div>
        <div class="processing-library-list">${rows.map((item,index) => `<article class="processing-library-row" draggable="true" data-profile-id="${esc(item.id)}">
          <span class="profile-grip" aria-hidden="true">⠿</span><div class="profile-info"><strong>${esc(item.name)}</strong><span>${esc(item.api ? `${summaryProviderMeta(item.provider).label} · ${item.model}` : PROCESSING_TOOLS[item.tool === 'custom' ? item.provider : item.tool] || item.provider)}</span></div>
          <button type="button" class="mini-button ${item.id === active ? 'profile-current' : ''}" data-profile-action="select">${item.id === active ? '当前使用' : '设为默认'}</button>
          <button type="button" class="mini-button" data-profile-action="edit">编辑</button>
          ${['workbuddy','doubao-cli'].includes(item.tool) ? '<button type="button" class="mini-button" data-profile-action="connect">连接</button>' : ''}
          <button type="button" class="mini-button" data-profile-action="up" aria-label="上移" ${index === 0 ? 'disabled' : ''}>↑</button><button type="button" class="mini-button" data-profile-action="down" aria-label="下移" ${index === rows.length-1 ? 'disabled' : ''}>↓</button>
          <button type="button" class="mini-button is-danger" data-profile-action="delete">删除</button>
        </article>`).join('') || '<p class="field-hint">还没有添加工具，点击“＋ 添加”开始配置。</p>'}</div></section>`;
    }).join('');
    $$('[data-profile-add]',library).forEach(button => button.onclick = () => open(button.dataset.profileAdd));
    $$('.processing-library-row',library).forEach(row => {
      const stage = row.closest('[data-stage]').dataset.stage;
      const item = entries(stage).find(p => p.id === row.dataset.profileId);
      row.ondragstart = event => event.dataTransfer.setData('text/plain', `${stage}:${item.id}`);
      row.ondragover = event => event.preventDefault();
      row.ondrop = event => {
        event.preventDefault();
        const [sourceStage, id] = event.dataTransfer.getData('text/plain').split(':');
        if (sourceStage === stage) reorder(stage,id,item.id);
      };
      $$('[data-profile-action]',row).forEach(button => button.onclick = async () => {
        const action = button.dataset.profileAction;
        if (action === 'edit') return item.api ? openSummaryModelEditor(item.id) : open(stage,item);
        if (action === 'connect') {
          const container = document.createElement('dialog');
          container.className = 'dialog';
          const cli = $(`[data-processing-cli="${item.tool}"]`);
          const parent = cli.parentNode;
          cli.hidden = false;
          container.innerHTML = '<button class="dialog-close" type="button" aria-label="关闭">×</button><p class="field-hint">需要本地文件助手。首次使用或升级后，请到“文件与助手”查看安装、更新步骤。</p>';
          container.append(cli); document.body.append(container);
          container.querySelector('button').onclick = () => container.close();
          container.onclose = () => { parent.append(cli); container.remove(); };
          container.showModal(); updatePanels(); cli.hidden = false;
          $('.processing-actions',cli).hidden = false;
          send('get-processing-tool-status').then(({tools}) => {
            const tool = tools?.[item.tool];
            $('[data-processing-status]',cli).textContent = tool?.available ? '已检测到工具，可以登录或测试连接。' : tool?.error || '尚未检测到工具，请检查安装和登录状态。';
          }).catch(error => { $('[data-processing-status]',cli).textContent = error.message; });
          return;
        }
        if (action === 'up' || action === 'down') {
          const rows = entries(stage), index = rows.findIndex(p => p.id === item.id);
          return reorder(stage,item.id,rows[index + (action === 'up' ? -1 : 1)]?.id);
        }
        if (action === 'select') return mutate(() => {
          if (stage === 'asr') asrActive = item.id;
          else { summaryActive = item.id; if (item.api) { item.enabled = true; const model = summaryModelById(item.id); model.enabled = true; } }
        });
        if (action === 'delete' && confirm(`确认删除“${item.name}”？`)) {
          if (busy) return;
          busy = true;
          const previous = [structuredClone(asrProfiles), structuredClone(summaryTools), asrActive, summaryActive];
          const previousModels = snapshotSummaryModels(), previousSettings = structuredClone(state.settings);
          try {
            if (item.api) state.summaryModelDrafts = state.summaryModelDrafts.filter(m => m.id !== item.id);
            if (stage === 'asr') { asrProfiles = asrProfiles.filter(p => p.id !== item.id); if (asrActive === item.id) asrActive = asrProfiles[0]?.id || ''; }
            else { summaryTools = summaryTools.filter(p => p.id !== item.id); if (summaryActive === item.id) summaryActive = entries('summary')[0]?.id || ''; }
            await persist();
            const credentialId = item.api ? item.id : item.credentialId;
            if (credentialId) await send('save-summary-model-credential', { modelId: credentialId, clear: true });
          } catch (error) {
            [asrProfiles, summaryTools, asrActive, summaryActive] = previous;
            state.summaryModelDrafts = previousModels;
            try { state.settings = await send('update-settings', {settings:previousSettings}); await persist(); }
            catch (rollbackError) { notify(`${error.message}；恢复配置失败：${rollbackError.message}`); return; }
            notify(error.message);
          } finally { busy = false; render(); }
        }
      });
    });
  }
  async function reorder(stage,id,targetId) {
    if (!targetId || id === targetId) return;
    const rows = entries(stage), from = rows.findIndex(p => p.id === id), to = rows.findIndex(p => p.id === targetId);
    if (from < 0 || to < 0) return;
    rows.splice(to,0,rows.splice(from,1)[0]);
    if (stage === 'asr') return mutate(() => { asrProfiles = rows; });
    const oldOrder = state.settings.summaryEntryOrder;
    try { state.settings = await send('update-settings', { settings: { summaryEntryOrder: rows.map(p => p.id) } }); }
    catch (error) { state.settings.summaryEntryOrder = oldOrder; notify(error.message); }
    render();
  }
  library.refresh = () => {
    if (!summaryActive || !entries('summary').some(p => p.id === summaryActive)) summaryActive = state.summaryModelDrafts.find(m => m.enabled)?.id || summaryTools[0]?.id || '';
    render();
  };
  render();
  mountPromptLibrary();
}

const ASR_PROFILE_FIELDS = ['localQwenModel','qwenAsrEndpoint','qwenAsrModel','doubaoAsrEndpoint','doubaoAsrResourceId','customAsrEndpoint','customAsrModel'];

function mountPromptLibrary() {
  const controls = $('.processing-prompt');
  controls.hidden = true;
  const manager = $('#prompt-manager');
  const list = document.createElement('section');
  list.className = 'processing-library-section';
  list.id = 'prompt-library';
  controls.after(list);
  $('#prompt-library-dialog')?.remove();
  const dialog = document.createElement('dialog');
  dialog.id = 'prompt-library-dialog';
  dialog.className = 'dialog model-editor-dialog';
  dialog.innerHTML = '<button type="button" class="dialog-close" aria-label="关闭">×</button><h2>编辑提示词模板</h2>';
  manager.hidden = false;
  manager.querySelector('label').hidden = true;
  $('.prompt-actions',manager).hidden = true;
  dialog.append(manager);
  const save = document.createElement('button');
  save.type = 'button'; save.className = 'primary-button'; save.textContent = '保存模板';
  dialog.append(save); document.body.append(dialog);
  dialog.querySelector('.dialog-close').onclick = () => dialog.close();
  dialog.onclose = () => {
    state.summaryPromptDrafts = structuredClone(state.settings.summaryPromptVersions || []);
    state.summaryPromptActiveId = state.settings.activeSummaryPromptId || '';
    refreshSummaryPromptSelect(state.summaryPromptActiveId);
    loadSummaryPromptEditor(state.summaryPromptActiveId);
    render();
  };
  async function persist() {
    state.settings = await send('update-settings', { settings: {
      summaryPromptVersions: state.summaryPromptDrafts, activeSummaryPromptId: state.summaryPromptActiveId
    }});
    refreshSummaryPromptSelect(state.summaryPromptActiveId);
    render();
  }
  save.onclick = async () => {
    save.disabled = true;
    try {
      syncSummaryPromptEditor();
      if (state.summaryPromptDrafts.some(p => !p.content.trim())) throw new Error('提示词内容不能为空');
      await persist(); dialog.close();
    } catch (error) { notify(error.message); }
    finally { save.disabled = false; }
  };
  function edit(id) { loadSummaryPromptEditor(id); dialog.showModal(); }
  function render() {
    list.innerHTML = `<div class="settings-section-heading"><h3>总结提示词模板</h3><button type="button" class="mini-button" data-prompt-new>＋ 新建</button></div><div class="processing-library-list">${state.summaryPromptDrafts.map(p => `<article class="processing-library-row" data-prompt-id="${esc(p.id)}"><div class="profile-info"><strong>${esc(p.name)}</strong><span>v${esc(p.version)}${p.builtin ? ' · 内置' : ''}</span></div><button type="button" class="mini-button ${p.id === state.summaryPromptActiveId ? 'profile-current' : ''}" data-prompt-action="select">${p.id === state.summaryPromptActiveId ? '当前使用' : '设为默认'}</button><button type="button" class="mini-button" data-prompt-action="edit">编辑</button><button type="button" class="mini-button is-danger" data-prompt-action="delete">删除</button></article>`).join('') || '<p class="field-hint">还没有提示词模板，请新建或恢复内置模板。</p>'}</div><button type="button" class="mini-button prompt-restore" data-prompt-restore>恢复缺少的内置模板</button>`;
    $('[data-prompt-new]',list).onclick = () => {
      if (state.summaryPromptDrafts.length >= 20) return notify('模板总数不能超过 20');
      const item = {id:`custom-${crypto.randomUUID()}`,name:'自定义总结',version:'1.0.0',content:'请根据文字稿总结 {{title}} 的主要内容。',builtin:false};
      state.summaryPromptDrafts.push(item);
      state.summaryPromptActiveId ||= item.id;
      refreshSummaryPromptSelect(item.id); edit(item.id);
    };
    $('[data-prompt-restore]',list).onclick = async () => {
      const previous = structuredClone(state.summaryPromptDrafts);
      try {
        const defaults = await send('get-builtin-summary-prompts');
        const missing = defaults.filter(p => !summaryPromptById(p.id));
        if (state.summaryPromptDrafts.length + missing.length > 20) throw new Error('模板总数不能超过 20');
        state.summaryPromptDrafts.push(...missing);
        state.summaryPromptActiveId ||= state.summaryPromptDrafts[0]?.id || '';
        await persist();
      } catch (error) { state.summaryPromptDrafts = previous; render(); notify(error.message); }
    };
    $$('[data-prompt-action]',list).forEach(button => button.onclick = async () => {
      const id = button.closest('[data-prompt-id]').dataset.promptId;
      const action = button.dataset.promptAction;
      if (action === 'edit') return edit(id);
      if (action === 'delete' && !confirm('确认删除这个提示词模板？')) return;
      const previous = structuredClone(state.summaryPromptDrafts), active = state.summaryPromptActiveId;
      if (action === 'delete') {
        state.summaryPromptDrafts = state.summaryPromptDrafts.filter(p => p.id !== id);
        if (state.summaryPromptActiveId === id) state.summaryPromptActiveId = state.summaryPromptDrafts[0]?.id || '';
      } else state.summaryPromptActiveId = id;
      try { await persist(); loadSummaryPromptEditor(state.summaryPromptActiveId); }
      catch (error) { state.summaryPromptDrafts = previous; state.summaryPromptActiveId = active; render(); notify(error.message); }
    });
  }
  render();
}

'use strict';
'require baseclass';
'require form';
'require udx';

/* 移动网络功能构件（无 view 壳）。原 view/udx/network.js 的连接/频段/运营商/APN
 * 与网络面板 iframe 全搬到这里，供：
 *   - view/udx/overview.js  数据看板（全部功能卡片）
 *   - view/udx/panel.js     独立「网络面板」页（只用 burnPanel）
 * 复用。构造一次，轮询只调 update()，避免表单/扫描结果/AT 输出被重建。
 * tab 变量与 readTab/writeTab 不在本模块——看板没有 tab。
 */

var STEPS = [
    {key : 'policy', title : 'Connection policy'},
    {key : 'radio', title : 'Radio state'},
    {key : 'slot', title : 'SIM slot'},
    {key : 'mode', title : 'Network mode'},
    {key : 'dial', title : 'Data connection'}
];
var MODES = {
    auto : [ 'nr_lte', 'sa_nsa' ],
    sa : [ 'nr_only', 'sa_only' ],
    nsa : [ 'nr_lte', 'nsa_only' ],
    lte : [ 'lte_only', 'sa_nsa' ],
    all : [ 'nr_lte_wcdma_gsm', 'sa_nsa' ]
};
var MODE_TITLE = {
    auto : '5G / 4G automatic (SA + NSA)',
    sa : '5G SA only',
    nsa : '5G NSA',
    lte : '4G LTE only',
    all : '5G / 4G / 3G / 2G automatic'
};
var BRANDS = {
    china_mobile : 'China Mobile',
    china_unicom : 'China Unicom',
    china_telecom : 'China Telecom',
    china_broadnet : 'China Broadnet'
};
var LTE_BANDS = [ 'B1', 'B3', 'B5', 'B8', 'B34', 'B38', 'B39', 'B40', 'B41' ];
var NR_BANDS = [ 'n1', 'n3', 'n5', 'n8', 'n28', 'n41', 'n77', 'n78', 'n79' ];
var ACT_TITLE = {7 : 'LTE', 11 : 'NR', 13 : 'NR + LTE'};


/* ------------------------------------------------------------------------- */
/* small DOM helpers — plain controls so disabled states and inline messages
 * stay under our control instead of being rebuilt by a form engine */
function input(value, opts) {
    opts = opts || {};
    var node = E('input', {
        type : opts.password      ? 'password'
               : opts.number    ? 'number'
                                : 'text',
        'class' : 'cbi-input-' + (opts.number ? 'text' : 'text'),
        value : (value === null || value === undefined) ? '' : String(value)
    });
    if (opts.placeholder)
        node.placeholder = opts.placeholder;
    if (opts.min !== undefined)
        node.min = opts.min;
    if (opts.max !== undefined)
        node.max = opts.max;
    if (opts.step !== undefined)
        node.step = opts.step;
    node.style.maxWidth = opts.width || '220px';
    return node;
}
function select(options, selected) {
    var node = E('select', {'class' : 'cbi-input-select'}, options.map(function(o) {
        return E('option', {value : String(o[0]), selected : String(o[0]) === String(selected)},
                 o[1]);
    }));
    node.style.maxWidth = '260px';
    return node;
}
var field = udx.field;
function panel(title, hint) {
    var p = udx.panel(title, hint);
    p.foot.hidden = false;
    return p;
}
function note(text) {
    return E('div', {class : 'udx-empty'}, text);
}
function actionButton(label, run, opts) {
    opts = opts || {};
    var node = E('button', {
        type : 'button',
        'class' : 'cbi-button cbi-button-' + (opts.style || 'action')
    },
                 label);
    node.onclick = function() {
        if (node.disabled)
            return;
        node.disabled = true;
        node.classList.add('spinning');
        return udx.notify(run, opts.done).catch(function() {
        }).then(function() {
            node.disabled = false;
            node.classList.remove('spinning');
        });
    };
    return node;
}
/* Irreversible or paid actions get an explicit confirmation; the modal itself
 * is shared so the wording and the button order cannot drift per page. */
var confirm = udx.confirm;

/* ------------------------------------------------------------------------- */
/* "Connection" tab. The apply button is the only action in the product that
 * changes several things at once, so it has to say which of the five
 * operations failed instead of bubbling one toast. */
function buildConnection(status) {
    var current = udx.cellular(status);
    var physical = current.physical_sim || {}, slots = physical.slots || [];
    var activeSlot = slots.filter(function(x) {
        return x.slot === physical.slot;
    })[0];
    function selectedMode(c) {
        return c.mode === 'lte_only'                         ? 'lte'
               : c.mode === 'nr_only'                        ? 'sa'
               : c.mode === 'nr_lte_wcdma_gsm'               ? 'all'
               : (c.nr_capability || {}).mode === 'nsa_only' ? 'nsa'
                                                             : 'auto';
    }
    var m = new form.JSONMap({
        main : {
            data : current.data_requested ? '1' : '0',
            airplane : current.radio_enabled === false ? '1' : '0',
            slot : String(physical.slot == null ? '' : physical.slot),
            mode : selectedMode(current),
            roaming : current.roaming_allowed ? '1' : '0',
            auto : current.automatic_connect ? '1' : '0'
        }
    });
    var s = m.section(form.NamedSection, 'main', 'main');
    s.anonymous = true;
    var data = s.option(form.Flag, 'data', _('Mobile data'));
    data.description = _('When off, the data connection is torn down but the radio stays on.');
    var airplane = s.option(form.Flag, 'airplane', _('Airplane mode'));
    airplane.description = _('Turning this on shuts the radio down; every network service stops.');
    var slot = s.option(form.ListValue, 'slot', _('SIM slot'));
    slots.filter(function(x) {
        return x.switch_supported || x.slot === physical.slot;
    }).forEach(function(x) {
        slot.value(String(x.slot), 'SIM ' + (x.slot + 1) +
                                       (x.slot === physical.slot ? ' (' + _('Current') + ')' : ''));
    });
    if (physical.slot == null)
        slot.value('', _('No card'));
    slot.readonly = !activeSlot || !activeSlot.switch_supported;
    slot.description = slot.readonly
                           ? _('This SIM slot cannot be switched; it is fixed by the hardware.')
                           : _('Switching slots disconnects the network for about ten seconds.');
    var mode = s.option(form.ListValue, 'mode', _('Network mode'));
    Object.keys(MODE_TITLE).forEach(function(k) {
        mode.value(k, _(MODE_TITLE[k]));
    });
    var roaming = s.option(form.Flag, 'roaming', _('Data roaming'));
    var auto = s.option(form.Flag, 'auto', _('Reconnect automatically'));
    auto.description = _('Redial after boot or a dropped connection.');

    var steps = udx.steps(STEPS.map(function(x) {
        return _(x.title);
    }));
    var applyButton = E('button', {type : 'button', 'class' : 'cbi-button cbi-button-apply'},
                        _('Apply changes'));
    var busyNote = E('span', {class : 'udx-note', hidden : true},
                     _('A speed test or a data burn is running. Stop it before changing the connection, otherwise the result is meaningless.'));
    applyButton.onclick = function() {
        if (applyButton.disabled)
            return;
        applyButton.disabled = true;
        applyButton.classList.add('spinning');
        return udx.notify(function() {
            return m.parse().then(function() {
                if (udx.speedRunning())
                    throw new Error(_('A speed test or a data burn is running. Stop it before changing the connection, otherwise the result is meaningless.'));
                var wanted = data.formvalue('main') === '1',
                    enabled = airplane.formvalue('main') !== '1',
                    roam = roaming.formvalue('main') === '1',
                    reconnect = auto.formvalue('main') === '1',
                    target = MODES[mode.formvalue('main')] || MODES.auto,
                    targetSlot = slot.readonly ? null : Number(slot.formvalue('main')),
                    fresh = udx.cellular(status);
                if (targetSlot !== null && targetSlot !== undefined && !isNaN(targetSlot) &&
                    targetSlot !== (fresh.physical_sim || {}).slot) {
                    var switchable = ((fresh.physical_sim || {}).slots || []).some(function(x) {
                        return x.slot === targetSlot && x.switch_supported;
                    });
                    if (!switchable)
                        throw new Error(_('The selected SIM slot cannot be switched on this device; choose another slot.'));
                }
                var tasks = [
                    {
                        label : _(STEPS[0].title),
                        run : function() {
                            return udx.execute('policy',
                                               {automatic_connect : reconnect, roaming : roam});
                        }
                    },
                    {
                        label : _(STEPS[1].title),
                        run : function() {
                            if (enabled === (fresh.radio_enabled !== false))
                                return null;
                            return udx.execute('radio', {enabled : enabled});
                        }
                    },
                    {
                        label : _(STEPS[2].title),
                        run : function() {
                            if (targetSlot === null || isNaN(targetSlot) ||
                                targetSlot === (fresh.physical_sim || {}).slot)
                                return null;
                            return udx.execute('physical_slot', {slot : targetSlot});
                        }
                    },
                    {
                        label : _(STEPS[3].title),
                        run : function() {
                            if (fresh.mode === target[0] &&
                                (fresh.nr_capability || {}).mode === target[1])
                                return null;
                            return udx.execute('network_configure',
                                               {mode : target[0], nr_capability : target[1]});
                        }
                    },
                    {
                        label : _(STEPS[4].title),
                        run : function() {
                            return udx.execute(wanted && enabled ? 'connect' : 'disconnect',
                                               wanted && enabled ? {automatic : false} : {});
                        }
                    }
                ];
                return udx.runSteps(steps, tasks).then(function() {
                    return {};
                });
            });
        }, _('All five steps finished.')).catch(function() {
        }).then(function() {
            applyButton.disabled = false;
            applyButton.classList.remove('spinning');
        });
    };
    var panelNode = panel(_('Connection'));
    /* 五个步骤的胶囊条已按用户 2026-11-23 要求去掉：卡片标题已经写着「连接」，
       下面紧跟一排 1~5 的步骤名再加一条「连接」大标题，三层标题叠在一起。
       steps 组件本身保留，runSteps 仍靠它记录哪一步失败(只是不挂进 DOM)。 */
    panelNode.foot.appendChild(applyButton);
    panelNode.foot.appendChild(busyNote);
    return {
        form : m.render(),
        panel : panelNode,
        /* 轮询时刷新闭包里的快照：应用按钮里的 fresh = udx.cellular(status)
           必须读到最新状态，否则按下的永远是页面打开那一刻的数据。
           只换引用，不重建表单——正在编辑的输入不能丢。 */
        update : function(d) { status = d; },
        onSpeed : function(state) {
            var busy = !!state.running;
            applyButton.disabled = busy;
            busyNote.hidden = !busy;
        }
    };
}

/* ------------------------------------------------------------------------- */
/* "Bands and cells" */
function buildBands(status) {
    var current = udx.cellular(status), limits = current.band_limits || {};
    var m = new form.JSONMap({
        main : {
            lte : (limits.lte || {}).unrestricted ? [] : (limits.lte || {}).bands || [],
            nr : (limits.nr || {}).unrestricted ? [] : (limits.nr || {}).bands || []
        }
    });
    var s = m.section(form.NamedSection, 'main', 'main');
    s.anonymous = true;
    var lte = s.option(form.MultiValue, 'lte', _('LTE bands'));
    LTE_BANDS.forEach(function(b) {
        lte.value(b);
    });
    var nr = s.option(form.MultiValue, 'nr', _('NR bands'));
    NR_BANDS.forEach(function(b) {
        nr.value(b);
    });
    lte.description = nr.description = _('Leave empty for all bands.');

    var applied = udx.table(_('Applied band limits'), [
        [
            'LTE',
            function(d) {
                var r = (udx.cellular(d).band_limits || {}).lte || {};
                return r.unrestricted ? _('Unrestricted') : r.bands;
            }
        ],
        [
            'NR',
            function(d) {
                var r = (udx.cellular(d).band_limits || {}).nr || {};
                return r.unrestricted ? _('Unrestricted') : r.bands;
            }
        ]
    ]);
    var locks = udx.table(_('Cell locks'), [ 'lte', 'nr' ].map(function(rat) {
        return [
            rat.toUpperCase(),
            function(d) {
                var r = (udx.cellular(d).cell_locks || {})[rat] || {};
                return r.error || (r.locked === false ? _('Unlocked')
                                   : r.locked         ? r.arfcn + ' / PCI ' + r.pci
                                                      : null);
            }
        ];
    }));
    var cells = udx.list([
        [
            _('Type'),
            function(r) {
                return String(r.rat || '').toUpperCase() + ' ' +
                       (r.serving ? _('Serving') : _('Neighbour'));
            }
        ],
        [
            _('Band'),
            function(r) {
                return r.band || r.band_candidates;
            }
        ],
        [
            _('Frequency point'),
            function(r) {
                return r.arfcn;
            }
        ],
        [
            'PCI',
            function(r) {
                return r.pci;
            }
        ],
        [
            'RSRP',
            function(r) {
                return r.rsrp;
            },
            function(v) {
                return udx.signalBadge('rsrp', v, ' dBm');
            }
        ],
        [
            'SINR',
            function(r) {
                return r.sinr;
            },
            function(v) {
                return udx.signalBadge('sinr', v, ' dB');
            }
        ]
    ], function(r) {
        return [ r.rat, r.serving, r.arfcn, r.pci ].join(':');
    }, false, function(get) {
        return actionButton(_('Lock cell'), function() {
            var r = get();
            return udx.execute('cell_lock', {rat : r.rat, arfcn : r.arfcn, pci : r.pci});
        });
    });
    var queries = E('p', {class : 'udx-note'});

    var bands = panel(_('Band locking'));
    bands.foot.appendChild(actionButton(_('Apply bands'), function() {
        return udx.execute('band_lock', {lte : lte.formvalue('main') || [],
                                         nr : nr.formvalue('main') || []});
    }, {style : 'apply'}));
    bands.foot.appendChild(actionButton(_('Unlock all bands'), function() {
        return udx.execute('unlock', {scope : 'bands'});
    }));
    bands.foot.appendChild(actionButton(_('Read band and cell locks'), function() {
        return udx.execute('advanced_refresh', {});
    }));

    var lastCells = [];   /* 上一次非空的小区列表，查询抖动时用它兜底 */
    var cellPanel = panel(_('Serving and neighbouring cells'));
    cellPanel.body.appendChild(cells.node);
    cellPanel.body.appendChild(queries);
    cellPanel.foot.appendChild(actionButton(_('Refresh cells'), function() {
        return udx.execute('cells_refresh', {});
    }));
    cellPanel.foot.appendChild(actionButton(_('Refresh serving cell'), function() {
        return udx.execute('serving_refresh', {});
    }));
    cellPanel.foot.appendChild(actionButton(_('Refresh neighbours'), function() {
        return udx.execute('neighbors_refresh', {});
    }));
    cellPanel.foot.appendChild(actionButton(_('Unlock all cells'), function() {
        return udx.execute('unlock', {scope : 'cells', rat : 'lte'}).then(function() {
            return udx.execute('unlock', {scope : 'cells', rat : 'nr'});
        });
    }));

    return {
        form : m.render(),
        applied : applied,
        locks : locks,
        panel : bands,
        cellPanel : cellPanel,
        update : function(d) {
            applied.update(d);
            locks.update(d);
            /* 模组的小区查询是间歇性的：这一轮可能返回空数组，下一轮又有。
               直接 update([]) 会把整张表清空，看着像"没有小区"。
               这里保留上一次非空结果，只有真的查到数据才替换。 */
            var now = udx.cellular(d).cells || [];
            if (now.length)
                lastCells = now;
            cells.update(now.length ? now : lastCells);
            var errors = udx.cellular(d).cell_query_errors || {};
            queries.textContent = Object.keys(errors).map(function(k) {
                return k + ': ' + errors[k];
            }).join('; ');
        }
    };
}

/* ------------------------------------------------------------------------- */
/* "Operators" */
function buildOperators() {
    var operators = [], scanned = false;
    var list = udx.list([
        [
            _('Operator'),
            function(r) {
                return r.name || r.short_name || r.plmn;
            }
        ],
        [
            'PLMN',
            function(r) {
                return r.plmn;
            }
        ],
        [
            _('Technology'),
            function(r) {
                return ACT_TITLE[r.act] || r.act;
            }
        ],
        [
            _('Status'),
            function(r) {
                return [ _('Unknown'), _('Available'), _('Current'), _('Forbidden') ][r.status] ||
                       _('Unknown');
            }
        ]
    ], function(r) {
        return r.plmn + ':' + r.act;
    }, false, function(get) {
        return actionButton(_('Register'), function() {
            var r = get();
            return udx.execute('operator_select', {plmn : r.plmn, act : Number(r.act)});
        });
    });
    var emptyNote = note(_('No scan results yet. Scan for operators to see what is available here.'));

    var plmn = input('', {placeholder : '46000', width : '140px'});
    var act = select([ [ 7, 'LTE' ], [ 11, 'NR' ], [ 13, 'NR + LTE' ] ], 7);

    var scanPanel = panel(_('Operator scan'));
    scanPanel.body.appendChild(emptyNote);
    scanPanel.body.appendChild(list.node);
    scanPanel.foot.appendChild(actionButton(_('Scan operators'), function() {
        return udx.execute('operators_scan', {}).then(function(r) {
            operators = r.operators || [];
            scanned = true;
            list.update(operators);
            emptyNote.hidden = operators.length > 0;
            return r;
        });
    }, {done : _('Scan finished.')}));
    scanPanel.foot.appendChild(actionButton(_('Automatic operator selection'), function() {
        return udx.execute('operator_auto', {});
    }));

    var manualPanel = panel(_('Manual registration'));
    manualPanel.body.appendChild(field('MCC/MNC', plmn));
    manualPanel.body.appendChild(field(_('Technology'), act));
    manualPanel.foot.appendChild(actionButton(_('Register manually'), function() {
        var value = (plmn.value || '').trim();
        if (!/^\d{5,6}$/.test(value))
            throw new Error(_('Enter a 5 or 6 digit MCC/MNC, for example 46000.'));
        return udx.execute('operator_select', {plmn : value, act : Number(act.value)});
    }));

    var registration = udx.table(null, [
        [
            _('Operator'),
            function(d) {
                var op = udx.cellular(d).operator || {};
                return BRANDS[op.brand] ? _(BRANDS[op.brand]) : (op.name || op.short_name);
            }
        ],
        [
            _('Home network'),
            function(d) {
                return udx.cellular(d).home_plmn;
            }
        ],
        [
            _('Status'),
            function(d) {
                var c = udx.cellular(d), reg = c.registration || {};
                return reg.registered ? _('Registered')
                       : c.state === 'waiting_registration' ? _('Searching for network')
                                                            : _('Not registered');
            }
        ],
        [
            _('Roaming'),
            function(d) {
                return udx.cellular(d).roaming;
            }
        ]
    ]);
    var regPanel = panel(_('Registration'));
    regPanel.body.appendChild(registration.node);

    return {
        panel : regPanel,
        scanPanel : scanPanel,
        manualPanel : manualPanel,
        update : function(d) {
            registration.update(d);
            if (!scanned)
                emptyNote.hidden = false;
        }
    };
}

/* ------------------------------------------------------------------------- */
/* "APN" */
function buildApn(status, initialApn) {
    var cellular = udx.cellular(status), profile = cellular.profile || {},
        auth = cellular.auth || {};
    var templates = (initialApn || {}).templates || [];
    var m = new form.JSONMap({
        main : {
            apn_mode : cellular.apn_mode === 'manual' ? 'manual' : 'auto',
            apn : profile.apn || '',
            pdp_type : profile.pdp_type || 'IPV4V6',
            username : auth.username || '',
            password : '',
            auth_method : auth.auth_method || 'none',
            template_name : ''
        }
    },
                             _('APN'));
    var s = m.section(form.NamedSection, 'main', 'main');
    s.anonymous = true;
    var apnMode = s.option(form.ListValue, 'apn_mode', _('APN mode'));
    apnMode.value('auto', _('Automatic'));
    apnMode.value('manual', _('Manual'));
    var apn = s.option(form.Value, 'apn', 'APN');
    apn.depends('apn_mode', 'manual');
    var pdp = s.option(form.ListValue, 'pdp_type', _('PDP type'));
    [ 'IPV4V6', 'IP', 'IPV6' ].forEach(function(x) {
        pdp.value(x);
    });
    pdp.depends('apn_mode', 'manual');
    var username = s.option(form.Value, 'username', _('Username'));
    username.depends('apn_mode', 'manual');
    var password = s.option(form.Value, 'password', _('Password'));
    password.password = true;
    password.depends('apn_mode', 'manual');
    password.placeholder = auth.password_set ? _('Unchanged') : '';
    var authMethod = s.option(form.ListValue, 'auth_method', _('Authentication'));
    authMethod.value('none', _('None'));
    authMethod.value('pap', 'PAP');
    authMethod.value('chap', 'CHAP');
    authMethod.depends('apn_mode', 'manual');
    var templateName = s.option(form.Value, 'template_name', _('New template name'));
    templateName.depends('apn_mode', 'manual');

    var templateSelect = select([ [ '0', _('Select a template') ] ], '0');
    function rebuildTemplates() {
        templateSelect.textContent = '';
        templateSelect.appendChild(E('option', {value : '0'}, _('Select a template')));
        templates.forEach(function(t) {
            templateSelect.appendChild(
                E('option', {value : String(t.id)}, t.name + ' — ' + t.apn));
        });
        templateSelect.disabled = !templates.length;
    }
    function refreshTemplates() {
        return udx.getAPN().then(function(r) {
            templates = (r && (r.templates || (r.apn || {}).templates)) || [];
            rebuildTemplates();
            return r;
        });
    }
    var templateList = udx.list([
        [
            _('Name'),
            function(r) {
                return r.name;
            }
        ],
        [ 'APN', function(r) {
            return r.apn;
        } ],
        [
            _('PDP type'),
            function(r) {
                return r.pdp_type;
            }
        ]
    ], function(r) {
        return r.id;
    }, false);

    var providerList = udx.list([
        [ _('Operator'), function(r) {
            return r.name;
        } ],
        [ 'MCC/MNC', function(r) {
            return r.plmn;
        } ],
        [ 'APN', function(r) {
            return r.apn;
        } ]
    ], function(r) {
        return r.plmn + ':' + r.apn;
    }, false, function(get) {
        return actionButton(_('Use APN'), function() {
            var r = get();
            return udx.execute('apn', {
                apn : r.apn,
                pdp_type : r.pdp_type,
                cid : 1,
                username : r.username || '',
                password : r.password || '',
                auth_method : r.auth_method || 'none'
            });
        });
    });
    var providerEmpty = note(_('Read the APNs stored on the SIM to see the carrier defaults.'));

    var edit = panel(_('Current APN'));
    /* The APN currently in use, so the form is not the only source of truth. */
    var current = udx.table(_('In use'), [
        [
            _('APN mode'),
            function(d) {
                return udx.cellular(d).apn_mode === 'manual' ? _('Manual') : _('Automatic');
            }
        ],
        [ 'APN', function(d) {
            return (udx.cellular(d).profile || {}).apn;
        } ],
        [
            _('PDP type'),
            function(d) {
                return (udx.cellular(d).profile || {}).pdp_type;
            }
        ],
        [
            _('Authentication'),
            function(d) {
                return (udx.cellular(d).auth || {}).auth_method;
            }
        ]
    ]);
    edit.body.appendChild(current.node);
    edit.foot.appendChild(actionButton(_('Apply APN'), function() {
        if (apnMode.formvalue('main') === 'auto')
            return udx.execute('apn_select', {mode : 'auto', template_id : 0});
        var value = (apn.formvalue('main') || '').trim();
        if (!value)
            throw new Error(_('Enter an APN name before applying a manual profile.'));
        return udx.execute('apn', {
            apn : value,
            pdp_type : pdp.formvalue('main'),
            cid : 1,
            username : username.formvalue('main') || '',
            password : password.formvalue('main') || null,
            auth_method : authMethod.formvalue('main')
        });
    }, {style : 'apply'}));
    edit.foot.appendChild(actionButton(_('Save as template'), function() {
        var name = (templateName.formvalue('main') || '').trim();
        if (!name)
            throw new Error(_('Enter a template name before saving.'));
        return udx.execute('apn_template_save', {
            id : 0,
            name : name,
            apn : apn.formvalue('main') || '',
            pdp_type : pdp.formvalue('main'),
            username : username.formvalue('main') || '',
            password : password.formvalue('main') || '',
            auth_method : authMethod.formvalue('main')
        }).then(refreshTemplates);
    }));
    edit.foot.appendChild(actionButton(_('Read SIM operator APNs'), function() {
        return udx.execute('operator_catalog', {}).then(function(r) {
            var rows = r.home_candidates || [];
            providerList.update(rows);
            providerEmpty.hidden = rows.length > 0;
            return r;
        });
    }));

    var templatePanel = panel(_('Templates'));
    templatePanel.body.appendChild(templateSelect);
    templatePanel.body.appendChild(templateList.node);
    templatePanel.body.appendChild(E('div', {class : 'udx-note'},
                                     _('Deleting a template only removes it from this device; the APN currently in use is not changed.')));
    templatePanel.foot.appendChild(actionButton(_('Use template'), function() {
        if (!templateSelect.value || templateSelect.value === '0')
            throw new Error(_('Choose a template first.'));
        return udx.execute('apn_select',
                           {mode : 'manual', template_id : Number(templateSelect.value)});
    }));
    templatePanel.foot.appendChild(actionButton(_('Delete template'), function() {
        if (!templateSelect.value || templateSelect.value === '0')
            throw new Error(_('Choose a template first.'));
        return udx.execute('apn_template_delete', {id : Number(templateSelect.value)})
            .then(refreshTemplates);
    }, {style : 'reset'}));

    var providerPanel = panel(_('Carrier APNs'));
    providerPanel.body.appendChild(providerEmpty);
    providerPanel.body.appendChild(providerList.node);
    /* 这里不再建「读取」按钮：它与「当前 APN」卡里的「读取 SIM 运营商 APN」
       调同一个 operator_catalog、填同一份 providerList，功能完全重复；
       overview 也不挂载 providerPanel.foot，建了只是白占一个 DOM 节点。 */

    rebuildTemplates();
    templateList.update(templates);

    return {
        form : m.render(),
        panel : edit,
        templatePanel : templatePanel,
        providerPanel : providerPanel,
        update : function(d) {
            current.update(d);
        }
    };
}

/* ------------------------------------------------------------------------- */
/* ---------------- 流量消耗页：嵌入移植的 FlowLoss 面板 ----------------
 * 用户 2026-11-23 要求「一模一样」，直接移植了上游源码
 * （https://github.com/arsnyeon/FlowLoss_SpeedTestPanel ，MIT）：
 * 在 .fl/src 里改品牌名、隐藏首页/关于导航、base 设为 /fl/ 后构建，
 * 产物随本包装到 /www/fl/，这里用 iframe 铺满内容区。
 * 说明：该面板是纯前端测速（浏览器直连节点），不走本机的 udx-speedtest 服务。
 */
function burnPanel() {
    /* 资源名按内容哈希（tools/patch-fl-panel.py），但 index.html 本身没有哈希：
     * 带上时间戳强制回源，否则浏览器可能拿旧 HTML 指向已经不存在的旧 bundle，
     * 或者继续跑上一版「浏览器侧测速」的页面。文档只有两 KB，代价可忽略。
     * 路径必须是 /fl/ 而不是 /fl/index.html：面板是 history 模式的 SPA，
     * /fl/index.html 会被路由当成未知路径渲染 404。 */
    var frame = E('iframe', {
        src : '/fl/?v=' + Date.now(),
        'class' : 'bn-frame',
        style : 'width:100%;height:calc(100vh - 148px);border:0;border-radius:12px;' +
                'background:#0a0a0a;display:block'
    });
    return {
        node : E('div', {class : 'bn-embed'}, [ frame ]),
        onSpeed : function() {
            /* 面板自带测速引擎，与本地 speedtest 任务互不影响 */
        }
    };
}

/* 组装除网络面板以外的全部移动网络构件。
 * apnState 由调用方用 L.resolveDefault 兜底。 */
function build(status, apnState) {
    var parts = {
        status : status,
        connection : buildConnection(status),
        bands : buildBands(status),
        operators : buildOperators(),
        apn : buildApn(status, apnState)
    };
    return Promise.all([ parts.connection.form, parts.bands.form, parts.apn.form ])
        .then(function(forms) {
            parts.forms = forms;
            return parts;
        });
}

return baseclass.extend({
    build : build,
    burnPanel : burnPanel
});

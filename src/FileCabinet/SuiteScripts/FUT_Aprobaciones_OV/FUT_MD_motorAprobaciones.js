/**
 * @NApiVersion 2.1
 * @NModuleScope SameAccount
 * FUT - Motor de aprobaciones y matrices existentes.
 */
define(['N/search', 'N/error', './FUT_MD_configAprobaciones'],
    (search, error, C) => {
    const F = C.F;
    // Orden: 1,2,3,4,5,6,8,7. Aprobación Especial fuera de alcance.
    const RULES = Object.freeze([
        { code:'1', name:'% de descuento', condition:'custbody_nso_fut_discount_rate', approved:'custbody_nso_fut_app_percent_discount' },
        { code:'2', name:'Precio específico', condition:'custbody_nso_fut_price_specific', approved:'custbody_nso_fut_app_specific_price' },
        { code:'3', name:'Días de crédito', condition:'custbody_nso_fut_days_credit', approved:'custbody_nso_fut_app_credit_days', first:'custbody_nso_aprobacion_dias_credito_2' },
        { code:'4', name:'Monto de crédito adicional', condition:'custbody_nso_fut_credit_add', approved:'custbody_nso_fut_app_additional_credit', first:'custbody_nso_aprob_monto_cred_ad_2' },
        { code:'5', name:'Días de vencimiento', condition:'custbody_nso_fut_expiration_days', approved:'custbody_nso_app_expiration_days' },
        { code:'6', name:'Nivel de precio / Venta contado', condition:'custbody_nos_fut_level_price', approved:'custbody_nso_fut_app_price_level' },
        { code:'8', name:'Ventas de taller', condition:'custbody_nso_fut_workshop_sales', approved:'custbody_nso_fut_app_workshop_sales' },
        { code:'7', name:'Crédito excedido', condition:'custbody_nos_fut_credit_exceeded', approved:'custbody_nso_app_credit_exceeded' }
    ]);
    const isOn = value => value === true || value === 'T';
    const get = (rec, fieldId) => rec.getValue({ fieldId });
    const put = (rec, fieldId, value) => rec.setValue({ fieldId, value });
    const num = (v, field) => {
        const n = Number(v);
        if (v === null || v === undefined || v === '' || !Number.isFinite(n)) {
            C.fail('Valor de cliente u orden no numérico en ' + field + '. No es seguro determinar las condiciones comerciales.');
        }
        return n;
    };
    // Un campo numérico opcional vacío no debe tratarse como un valor corrupto.
    // Si un campo sí contiene información, num() conserva la validación estricta.
    const vacio = v => v === null || v === undefined ||
        (typeof v === 'string' && v.trim() === '');
    const numOrZero = (v, field) => vacio(v) ? 0 : num(v, field);

    const sel = v => Array.isArray(v) ? (v[0] ? String(v[0].value) : '')
        : v && typeof v === 'object' ? String(v.value || '') : String(v || '');
    const checked = rec => RULES.filter(r => isOn(get(rec, r.condition)));

    function blankHistory() { return { version:1, cycle:1, state:'active', done:{}, rejections:[] }; }
    function readHistory(rec) {
        const raw = get(rec, F.history);
        if (!raw) return blankHistory();
        try {
            const h = JSON.parse(String(raw));
            if (!h || h.version !== 1 || typeof h.done !== 'object' ||
                !h.done || !Array.isArray(h.rejections) || !['active','rejected','approved','closed'].includes(h.state)) {
                throw Error('Formato inesperado');
            }
            // Compatibilidad con OV creadas antes del módulo de historial.
            h.cycle = Number.isInteger(Number(h.cycle)) && Number(h.cycle) > 0
                ? Number(h.cycle) : 1;
            return h;
        } catch (e) { C.fail('No fue posible consultar el historial de autorizaciones. Contacte a soporte.'); }
    }
    function writeHistory(rec, h) { put(rec, F.history, JSON.stringify(h)); }

    // Exención PRIORITARIA para formularios de aprobación inicial: basta con que
    // ambos atributos del cliente coincidan con la configuración comercial BASE.
    // No utilizar lockTerms / lockPrice: son para proteger el cambio de cliente.
    function coincideBase(terms, price, cfg) {
        return !!cfg.baseTerms && !!cfg.basePrice && !!terms && !!price &&
            String(terms) === String(cfg.baseTerms) &&
            String(price) === String(cfg.basePrice);
    }

    // Consulta ligera para VIEW y Suitelet; los checks existentes no se usan
    // para decidir la exención. Son condiciones de otras matrices.
    function clienteCoincideBase(rec, cfg) {
        const entity = get(rec, 'entity');
        if (!entity) return false;
        let x;
        try {
            x = search.lookupFields({
                type: search.Type.CUSTOMER, id: entity,
                columns: ['terms', 'pricelevel']
            });
        } catch (e) {
            C.fail('No fue posible validar el perfil base del cliente ' + entity +
                '. Detalle: ' + e.message);
        }
        return coincideBase(sel(x.terms), sel(x.pricelevel), cfg);
    }

    function customerInfo(rec, cfg) {
        const entity = get(rec, 'entity');
        if (!entity) C.fail('La OV no tiene cliente; no se pueden evaluar condiciones comerciales.');
        let x;
        try {
            x = search.lookupFields({
                type:search.Type.CUSTOMER, id:entity,
                columns:['terms','pricelevel','daysoverdue','consolbalance','creditlimit']
            });
        } catch (e) {
            C.fail('No se pudieron consultar términos, precio o crédito del cliente ' + entity +
                '. Revise los permisos y campos de búsqueda. Detalle: ' + e.message);
        }
        const terms = sel(x.terms), price = sel(x.pricelevel);
        // Los campos comerciales vacíos no deben impedir guardar una OV.
        // Si no coinciden con los valores base, la condición comercial 6 se activa
        // y se somete al flujo de aprobación correspondiente, cuando aplique.
        const total = num(get(rec,'total'), 'total de OV');
        // Si no hay saldo o días vencidos, esos indicadores equivalen a cero.
        const balance = numOrZero(x.consolbalance, 'consolbalance');
        const days = numOrZero(x.daysoverdue, 'daysoverdue');
        // Límite SIN CONFIGURAR es distinto de un límite explícito de 0.
        const limit = vacio(x.creditlimit) ? null : num(x.creditlimit, 'creditlimit');
        return { terms, price, total, balance, limit, days };
    }
    // Mismo concepto original de Netsoft, con limpieza de condiciones automáticas que ya no aplican.
    function refreshConditions(rec, cfg) {
        const x = customerInfo(rec, cfg);
        put(rec, 'custbody_nos_fut_level_price', x.terms !== cfg.baseTerms || x.price !== cfg.basePrice);
        // Sólo hay crédito excedido si existe un límite numérico configurado.
        // Un campo vacío no debe transformarse en límite 0 para esta comparación.
        put(rec, 'custbody_nos_fut_credit_exceeded',
            x.limit !== null && x.balance + x.total > x.limit);
        put(rec, 'custbody_nso_fut_expiration_days', x.days > 0);
        // Campo custom numérico: se escribe 0 como representación técnica de
        // "no configurado". NO usar este campo para inferir la política crediticia;
        // la regla de excedido utiliza x.limit (null cuando está sin definir).
        put(rec, 'custbody_nso_limite_credito', x.limit === null ? 0 : x.limit);
        put(rec, 'custbody_nso_limite_credito_actual', x.balance + x.total);
        return x; // Evita otra consulta al cliente en el beforeSubmit.
    }

    // Los aprobadores provienen de un campo Multi Select de Netsoft.
    // Los resultados de búsqueda pueden mostrar IDs separados por coma y,
    // dependiendo del origen/representación, por caracteres de control (0x05).
    // NO reutilizar C.idList() para este campo: fue diseñado para listas de
    // configuración en texto y no interpreta todas las representaciones Multi Select.
    function idsAprobadores(raw, detalleId, condicion) {
        const entradas = Array.isArray(raw) ? raw : [raw];
        const tokens = [];
        for (const entrada of entradas) {
            if (entrada === null || entrada === undefined || entrada === '') continue;
            const valor = entrada && typeof entrada === 'object'
                ? entrada.value : entrada;
            if (valor === null || valor === undefined || valor === '') continue;
            String(valor).split(/[\s,;\u0000-\u001F]+/).forEach(id => {
                if (id) tokens.push(id);
            });
        }
        const invalidos = tokens.filter(id => !/^\d+$/.test(id) || Number(id) <= 0);
        if (invalidos.length) {
            C.fail('Formato de aprobadores inválido en detalle de matriz ' +
                detalleId + ', condición ' + condicion + '. Revise el campo ' +
                'custrecord_dapm_approval_alternate (IDs no numéricos).');
        }
        return [...new Set(tokens)];
    }

    function matrix(code, subsidiary, cfg) {
        const parents = [];
        search.create({
            type:'customrecord_nso_approval_matrix',
            filters:[['isinactive','is','F'],'AND',
                ['custrecord_apm_subsidiary','anyof',String(subsidiary)],'AND',
                ['custrecord_apm_list_type_approval','anyof',String(code)]],
            columns:['internalid']
        }).run().each(row => { parents.push(String(row.id)); return true; });
        if (parents.length > 1) C.fail('Matrices duplicadas para condición ' + code + ' y subsidiaria ' + subsidiary + '.');
        if (!parents.length) return [];
        const result = {};
        search.create({
            type:'customrecord_nso_detail_apm',
            filters:[['isinactive','is','F'],'AND',
                ['custrecord_dapm_detail_approval','anyof',parents[0]]],
            columns:['custrecord_dapm_level_approval','custrecord_dapm_approval_alternate']
        }).run().each(row => {
            const lvl = Number(row.getValue({name:'custrecord_dapm_level_approval'}));
            const users = idsAprobadores(
                row.getValue({name:'custrecord_dapm_approval_alternate'}),
                String(row.id || ''), code);
            if (![1,2].includes(lvl)) C.fail('Nivel de matriz no soportado: ' + lvl + ' en condición ' + code);
            if (!result[lvl]) result[lvl] = new Set();
            users.forEach(id => result[lvl].add(id));
            return true;
        });
        if (result[2] && !result[1]) C.fail('Matriz sin nivel 1 para condición ' + code);
        return Object.keys(result).map(lvl => ({level:Number(lvl), users:[...result[lvl]]}))
            .sort((a,b) => a.level-b.level);
    }
    function stageList(rec, cfg) {
        const sub = get(rec,'subsidiary');
        if (!sub) C.fail('OV sin subsidiaria para evaluar la matriz.');
        return checked(rec).map(rule => {
            const levels = matrix(rule.code,sub,cfg);
            return {rule, levels};
        });
    }
    function nextStage(rec, cfg, hist) {
        if (hist.state === 'closed') return {blocked:true, reason:'Esta orden está cerrada definitivamente y no admite nuevas autorizaciones.'};
        if (hist.state === 'rejected') return {blocked:true, reason:'La orden fue rechazada. Debe corregirse y reenviarse a aprobación.'};
        const groups = stageList(rec,cfg);
        for (const group of groups) {
            if (!group.levels.length || group.levels.some(l => !l.users.length)) {
                return {blocked:true, reason:'No hay aprobadores activos configurados para ' + group.rule.name + '.', rule:group.rule};
            }
            for (const level of group.levels) {
                if (!(hist.done[group.rule.code] && hist.done[group.rule.code][level.level])) {
                    return {blocked:false, rule:group.rule, level:level.level, users:level.users};
                }
            }
        }
        return null;
    }
    function allDone(rec, cfg, h) {
        const stage = nextStage(rec,cfg,h);
        return stage === null;
    }
    function resetApprovals(rec, h, esCreacion) {
        const blank = blankHistory();
        blank.cycle = esCreacion ? 1 : (Number(h && h.cycle) || 1) + 1;
        blank.rejections = h && Array.isArray(h.rejections) ? h.rejections : [];
        for (const rule of RULES) {
            put(rec,rule.approved,false);
            if (rule.first) put(rec,rule.first,false);
        }
        put(rec,F.next,[]);
        put(rec,F.level,null);
        put(rec,F.reason,'');
        writeHistory(rec,blank);
        return blank;
    }
    function sync(rec,cfg,h) {
        // Los checkboxes son representación del historial validado.
        const active = checked(rec);
        const groups = active.map(rule => ({rule,levels:matrix(rule.code,get(rec,'subsidiary'),cfg)}));
        for (const rule of RULES) {
            const group = groups.find(g => g.rule.code === rule.code);
            const d = h.done[rule.code] || {};
            const allLevels = group && group.levels.length > 0 &&
                group.levels.every(l => !!d[l.level]);
            put(rec,rule.approved,!!allLevels);
            if (rule.first) put(rec,rule.first,!!(group && group.levels.length > 1 && d[1]));
        }
        const next = nextStage(rec,cfg,h);
        if (next && !next.blocked) {
            put(rec,F.next,next.users.map(Number));
            put(rec,F.level,String(next.level));
            put(rec,'orderstatus','A');
            h.state = 'active';
        } else if (next && next.blocked) {
            put(rec,F.next,[]);
            put(rec,F.level,null);
            put(rec,'orderstatus','A');
            if (h.state !== 'rejected') h.state = 'active';
        } else {
            put(rec,F.next,[]);
            put(rec,F.level,null);
            put(rec,'orderstatus','B');
            h.state = 'approved';
        }
        writeHistory(rec,h);
        return next;
    }
    const norm = v => v === null || v === undefined ? '' : String(v).trim();
    const lineFields = ['item','quantity','rate','price','amount'];
    function lineSnapshot(rec) {
        let n;
        try { n = rec.getLineCount({sublistId:'item'}); }
        catch(e) { return null; }
        const rows=[];
        for (let i=0; i<n; i++) {
            const a=[];
            for (const fieldId of lineFields) {
                let v='';
                try { v=rec.getSublistValue({sublistId:'item',fieldId,line:i}); } catch(e) {}
                a.push(norm(v));
            }
            rows.push(a);
        }
        return JSON.stringify(rows);
    }
    function changed(oldRec,newRec,partial) {
        if (!oldRec) return true;
        const monitored = ['entity','total'].concat(RULES.map(r=>r.condition));
        const fields = partial && newRec.getFields ? new Set(newRec.getFields()) : null;
        for (const fieldId of monitored) {
            if (fields && !fields.has(fieldId)) continue;
            if (norm(get(oldRec,fieldId)) !== norm(get(newRec,fieldId))) return true;
        }
        if (!partial) {
            const a=lineSnapshot(oldRec), b=lineSnapshot(newRec);
            if (a === null || b === null) C.fail('No fue posible comparar las líneas de la OV para determinar reaprobación.');
            if (a !== b) return true;
        }
        return false;
    }
    // Etapas de condiciones DIFERENTES que el usuario puede autorizar.
    // Mantiene el orden de niveles dentro de cada condición; una etapa de
    // otra condición no bloquea las autorizaciones para las que ya tiene permiso.
    function etapasDisponibles(rec, cfg, hist, userId) {
        if (hist.state === 'closed' || hist.state === 'rejected') return [];
        const usuario = String(userId);
        const disponibles = [];
        for (const group of stageList(rec, cfg)) {
            // No autorizar una matriz incompleta: su configuración debe revisarse.
            if (!group.levels.length || group.levels.some(l => !l.users.length)) continue;
            const aprobados = hist.done[group.rule.code] || {};
            const pendiente = group.levels.find(l => !aprobados[l.level]);
            if (pendiente && pendiente.users.includes(usuario)) {
                disponibles.push({rule: group.rule, level: pendiente.level,
                    users: pendiente.users});
            }
        }
        return disponibles;
    }

    function approve(rec,cfg,userId) {
        const h=readHistory(rec);
        if (h.state === 'closed') C.fail('La orden está cerrada y no admite autorizaciones.');
        if (h.state === 'rejected') C.fail('La orden fue rechazada y no está disponible para aprobación.');
        if (get(rec,'orderstatus') !== 'A') C.fail('La orden ya no está pendiente de aprobación. Actualice su pantalla.');
        const autorizables = etapasDisponibles(rec,cfg,h,userId);
        if (!autorizables.length) {
            C.fail('No está autorizado en ninguna etapa pendiente de las matrices ' +
                'comerciales de esta orden. Revise el nivel y la asignación de aprobadores.');
        }
        const actions=[];
        for (const etapa of autorizables) {
            if (!h.done[etapa.rule.code]) h.done[etapa.rule.code]={};
            h.done[etapa.rule.code][etapa.level]={by:String(userId),at:new Date().toISOString()};
            actions.push(etapa.rule.name+' (nivel '+etapa.level+')');
        }
        // Consolida todos los checks al finalizar. Una condición con dos
        // niveles conserva el check final en F hasta que ambos estén aprobados.
        sync(rec,cfg,h);
        return {actions, complete:allDone(rec,cfg,h)};
    }
    function reject(rec,cfg,userId,reason) {
        const h=readHistory(rec), next=nextStage(rec,cfg,h);
        if (get(rec,'orderstatus') !== 'A' || !next || next.blocked || !next.users.includes(String(userId))) {
            C.fail('No está autorizado para rechazar la condición pendiente. Actualice su pantalla.');
        }
        const text=String(reason||'').trim();
        if (text.length<5 || text.length>1000) C.fail('Indique un motivo de rechazo de 5 a 1000 caracteres.');
        h.rejections.push({by:String(userId),at:new Date().toISOString(),reason:text,condition:next.rule.code,level:next.level,cycle:h.cycle});
        h.rejections=h.rejections.slice(-30);
        h.done={}; h.state='rejected';
        RULES.forEach(r=>{ put(rec,r.approved,false); if(r.first)put(rec,r.first,false); });
        put(rec,F.reason,text); put(rec,F.level,null); put(rec,F.next,[]); put(rec,'orderstatus','A');
        writeHistory(rec,h);

        
        if (cfg.closeOnReject) {
            const n=rec.getLineCount({sublistId:'item'});
            for (let i=0; i<n; i++) {
                rec.setSublistValue({sublistId:'item',fieldId:'isclosed',line:i,value:true});
            }
        }
        return {reason:text,closedLines:!!cfg.closeOnReject};
    }
    return {RULES,checked,readHistory,writeHistory,blankHistory,refreshConditions,
        coincideBase,clienteCoincideBase,matrix,
        nextStage,allDone,resetApprovals,sync,changed,etapasDisponibles,approve,reject,isOn};
});

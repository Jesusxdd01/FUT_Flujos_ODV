/**
 * @NApiVersion 2.1
 * @NScriptType Suitelet
 * FUT | Aprobar, Rechazar o Cerrar OV; motivos de catálogo e historial.
 * Script: customscript_fut_sl_ordenAprob
 * Deploy: customdeploy_fut_sl_ordenAprob
 */
define(['N/record', 'N/runtime', 'N/ui/serverWidget', 'N/log', 'N/search',
        './FUT_MD_configAprobaciones', './FUT_MD_motorAprobaciones',
        './FUT_MD_historialAprobaciones', './FUT_MD_cierreOV',
        './FUT_MD_notificaciones', './FUT_MD_dispararNotificaciones'],
    (record, runtime, ui, log, search, C, M, H, Close, N, T) => {

    const soId = v => {
        if (!/^\d+$/.test(String(v || '')) || Number(v) <= 0)
            C.fail('ID de orden inválido.');
        return Number(v);
    };
    const load = id => record.load({type: record.Type.SALES_ORDER,
        id, isDynamic: false});
    const val = (rec, id) => rec.getValue({fieldId: id});
    const uid = () => String(runtime.getCurrentUser().id);

    // Los formularios excluidos no requieren aprobación; el User Event
    // los libera a Pendiente de fulfillment al crear o guardar.
    function exentoPorFormulario(rec, cfg) {
        return !M.isOn(val(rec, 'custbody_licitacion')) &&
            cfg.excluded.includes(String(val(rec, 'customform') || ''));
    }

    // Ruta independiente de las matrices.
    function exentoPorBase(rec, cfg) {
        return !M.isOn(val(rec, 'custbody_licitacion')) &&
            C.applies(rec, cfg, 'initial') &&
            M.clienteCoincideBase(rec, cfg);
    }

    function aprobacionGeneral(rec, cfg) {
        if (M.isOn(val(rec, 'custbody_licitacion')) ||
            exentoPorFormulario(rec, cfg)) return false;
        if (!C.applies(rec, cfg, 'initial')) return true;
        if (exentoPorBase(rec, cfg)) return false;
        return M.checked(rec).length === 0;
    }

    function processGeneralApproval(rec, cfg) {
        if (Close.isClosed(rec)) C.fail('La orden está cerrada definitivamente.');
        if (!aprobacionGeneral(rec, cfg)) {
            C.fail('La orden requiere aprobación mediante las matrices comerciales.');
        }
        if (String(val(rec, 'orderstatus') || '') !== 'A') {
            C.fail('La orden ya no está pendiente de aprobación. Actualice su pantalla.');
        }
        const usuario = uid();
        if (!/^\d+$/.test(usuario) || Number(usuario) <= 0) {
            C.fail('Se requiere un usuario autenticado para aprobar la orden.');
        }
        const h = M.readHistory(rec);
        if (h.state === 'closed' || h.state === 'rejected') {
            C.fail('La orden está cerrada o rechazada y no admite esta aprobación.');
        }
        const estadoAnterior = 'A/' + h.state;
        h.state = 'approved';
        h.generalApproval = {
            state: 'approved',
            by: usuario,
            at: new Date().toISOString()
        };
        M.writeHistory(rec, h);
        rec.setValue({fieldId: 'orderstatus', value: 'B'});
        rec.setValue({fieldId: C.F.next, value: []});
        rec.setValue({fieldId: C.F.level, value: null});
        const saved = rec.save({enableSourcing: false, ignoreMandatoryFields: false});
        // Se utiliza el tipo APROBACIÓN ya existente en el catálogo de historial.
        const salida = H.registrarSeguro({
            ordenId: saved,
            usuarioId: usuario,
            tipo: 'APROBACIÓN',
            ciclo: h.cycle,
            detalle: 'Aprobación general, sin aplicación de matrices comerciales.',
            estadoAnterior,
            estadoNuevo: 'B/approved',
            origen: 'SUITELET',
            clave: 'FUT_EVT_' + saved + '_APROBACION_GENERAL_C' + h.cycle
        });
        log.audit({title: 'FUT APROBACIÓN GENERAL', details: JSON.stringify({
            orden: saved, usuario, ciclo: h.cycle, historialRegistrado: salida.ok
        })});
        return {
            complete: true,
            actions: ['Aprobación general'],
            historialPendiente: !salida.ok
        };
    }

    function ensureAllowed(rec, cfg) {
        if (exentoPorFormulario(rec, cfg)) {
            C.fail('Este formulario está excluido de aprobaciones FUT. ' +
                'No es necesario aprobarlo; guarde la orden en edición ' +
                'si todavía aparece pendiente por una versión anterior.');
        }
        if (exentoPorBase(rec, cfg)) {
            C.fail('El cliente coincide con los términos y nivel de precio base. ' +
                'La OV está exenta de matrices; guarde la OV en edición ' +
                'para recalcular su estado, en lugar de autorizarla.');
        }
        if (Close.isClosed(rec)) {
            C.fail('Esta orden está cerrada definitivamente. No admite nuevas aprobaciones ni rechazos.');
        }
        if (!C.applies(rec, cfg, 'initial'))
            C.fail('Esta orden no tiene habilitado el proceso de autorizaciones de esta pantalla.');
        if (String(val(rec, 'orderstatus')) !== 'A')
            C.fail('La orden ya no está pendiente. Actualice su pantalla.');
        if (M.isOn(val(rec, 'custbody_licitacion')))
            C.fail('Las órdenes de licitación usan otro flujo.');
        if (!M.checked(rec).length)
            C.fail('Esta orden no tiene condiciones comerciales pendientes de autorización.');
    }

    // Pantalla común de RECHAZO / CIERRE, con mismo catálogo de motivos.
    // La advertencia se presenta previamente con N/ui/dialog en la OV.
    function actionForm(ctx, id, action) {
        const cfg = C.get();
        const rec = load(id);
        const closing = action === 'close';
        let next = null;
        let assessment = null;
        if (closing) {
            assessment = Close.assess(rec, cfg);
            Close.exigirAprobador(rec, cfg, uid(), assessment);
        } else {
            ensureAllowed(rec, cfg);
            next = M.nextStage(rec, cfg, M.readHistory(rec));
            if (!next || next.blocked || !next.users.includes(uid())) {
                C.fail('No está autorizado para rechazar la condición pendiente.');
            }
        }

        const form = ui.createForm({title: closing
            ? 'Motivo de cierre de orden de venta'
            : 'Rechazar aprobación comercial'});
        const detail = form.addField({id: 'custpage_detalle',
            label: closing ? 'Orden de venta' : 'Autorización',
            type: ui.FieldType.TEXT});
        detail.updateDisplayType({displayType: ui.FieldDisplayType.INLINE});
        detail.defaultValue = closing
            ? String(val(rec, 'tranid') || rec.id)
            : next.rule.name + ' - Nivel ' + next.level;

        const idField = form.addField({id: 'custpage_orden', label: 'Orden',
            type: ui.FieldType.TEXT});
        idField.updateDisplayType({displayType: ui.FieldDisplayType.HIDDEN});
        idField.defaultValue = String(id);

        const actionField = form.addField({id: 'custpage_accion', label: 'Acción',
            type: ui.FieldType.TEXT});
        actionField.updateDisplayType({displayType: ui.FieldDisplayType.HIDDEN});
        actionField.defaultValue = action;

        const reason = form.addField({id: 'custpage_motivo_id',
            label: closing ? 'Motivo de cierre' : 'Motivo de rechazo',
            type: ui.FieldType.SELECT,
            source: 'customrecord_fut_apr_motivo'});
        reason.isMandatory = true;

        if (closing) {
            const modo = form.addField({id:'custpage_modalidad_cierre',
                label:'Modalidad de cierre FUT',type:ui.FieldType.TEXT});
            modo.updateDisplayType({displayType:ui.FieldDisplayType.INLINE});
            modo.defaultValue = assessment.mode === Close.MODES.BEFORE_APPROVAL
                ? 'Cierre administrativo antes de aprobación (sin Closed nativo)'
                : assessment.mode === Close.MODES.RECONCILE
                    ? 'Completar cierre FUT sobre OV ya nativamente Closed'
                    : 'Cerrar nativamente TODAS las líneas de la OV';
            const resumen = form.addField({id:'custpage_resumen_cierre',
                label:'Situación operativa',type:ui.FieldType.TEXTAREA});
            resumen.updateDisplayType({displayType:ui.FieldDisplayType.INLINE});
            resumen.defaultValue=String(assessment.summary||'')+
                '\nCantidad ordenada: '+assessment.totals.ordered+
                ' | Surtida: '+assessment.totals.fulfilled+
                ' | Facturada: '+assessment.totals.billed+
                ' | Sin surtir: '+assessment.totals.remaining;
            const modoOculto = form.addField({id:'custpage_modo_original',
                label:'Modo al abrir',type:ui.FieldType.TEXT});
            modoOculto.updateDisplayType({displayType:ui.FieldDisplayType.HIDDEN});
            modoOculto.defaultValue=assessment.mode;
            const confirmation=form.addField({id:'custpage_confirmacion',
                label:'Confirmación previa',type:ui.FieldType.TEXT});
            confirmation.updateDisplayType({displayType:ui.FieldDisplayType.HIDDEN});
            confirmation.defaultValue='T';
            if (assessment.blockers.length) {
                const issues=form.addField({id:'custpage_bloqueos_cierre',
                    label:'No es posible cerrar hasta resolver lo siguiente',
                    type:ui.FieldType.TEXTAREA});
                issues.updateDisplayType({displayType:ui.FieldDisplayType.INLINE});
                issues.defaultValue=assessment.blockers.join('\n');
            }
            if (assessment.mode!==Close.MODES.BEFORE_APPROVAL) {
                const fin=form.addField({id:'custpage_conciliacion',
                    label:'Confirmo que se resolvió toda obligación financiera; ' +
                        'no habrá facturas ni surtidos adicionales desde esta OV',
                    type:ui.FieldType.CHECKBOX});
                fin.defaultValue='F';
                const warning=form.addField({id:'custpage_advertencia_financiera',
                    label:'Advertencia',type:ui.FieldType.TEXTAREA});
                warning.updateDisplayType({displayType:ui.FieldDisplayType.INLINE});
                warning.defaultValue='CERRAR NATIVAMENTE elimina esta OV de las colas de ' +
                    'surtido y facturación. Las devoluciones no sustituyen ' +
                    'la conciliación contable. El sistema no crea facturas, ' +
                    'notas de crédito ni reembolsos. Si NetSuite no confirma ' +
                    'el estado Closed, no se registrará el cierre FUT; ' +
                    'las líneas podrían haber quedado cerradas y requerir revisión.';
            }
        }
        if (!closing || !assessment.blockers.length) {
            form.addSubmitButton({label: closing
                ? 'Confirmar cierre nativo y FUT' : 'Confirmar rechazo'});
        }
        ctx.response.writePage(form);
    }

    // Buscar el motivo ACTIVO y conservar su nombre e ID.
    function motivoActivo(id) {
        const str = String(id === null || id === undefined ? '' : id).trim();
        if (!/^\d+$/.test(str) || Number(str) <= 0) {
            C.fail('Seleccione un motivo válido del catálogo.');
        }
        const rows = search.create({
            type: 'customrecord_fut_apr_motivo',
            filters: [['internalid', 'anyof', str], 'AND', ['isinactive', 'is', 'F']],
            columns: ['name']
        }).run().getRange({start: 0, end: 2}) || [];
        if (rows.length !== 1) {
            C.fail('El motivo seleccionado no está disponible. ' +
                'Vuelva a abrir el formulario y seleccione uno vigente.');
        }
        const nombre = String(rows[0].getValue({name: 'name'}) || '').trim();
        if (!nombre) C.fail('El motivo seleccionado no tiene nombre configurado.');
        return {id: Number(str), nombre};
    }

    function nuevasAutorizaciones(antes, despues) {
        const cambios = [];
        Object.keys(despues.done || {}).forEach(code => {
            Object.keys(despues.done[code] || {}).forEach(level => {
                const existia = antes.done[code] && antes.done[code][level];
                if (!existia) cambios.push({code, level: Number(level)});
            });
        });
        const orden = M.RULES.map(r => r.code);
        cambios.sort((a, b) => orden.indexOf(a.code) - orden.indexOf(b.code) ||
            a.level - b.level);
        return cambios;
    }

    // Las aprobaciones y rechazos mantienen exactamente el motor ya probado.
    function processApproval(id, action, reasonId) {
        const cfg = C.get();
        const rec = load(id);
        if (exentoPorFormulario(rec, cfg)) {
            C.fail('Este formulario está excluido del flujo FUT. ' +
                'No requiere aprobación o rechazo; guarde la orden si está pendiente.');
        }
        if (action !== 'close' && exentoPorBase(rec, cfg)) {
            C.fail('La OV está exenta de aprobación comercial por el perfil base del cliente.');
        }
        if (action === 'approve' && aprobacionGeneral(rec, cfg)) {
            return processGeneralApproval(rec, cfg);
        }
        ensureAllowed(rec, cfg);
        const usuario = uid();
        const anterior = M.readHistory(rec);
        const etapaAnterior = M.nextStage(rec, cfg, anterior);
        const estadoAnterior = String(val(rec, 'orderstatus')) + '/' + anterior.state;
        const motivo = action === 'reject' ? motivoActivo(reasonId) : null;
        const result = action === 'approve'
            ? M.approve(rec, cfg, usuario)
            : M.reject(rec, cfg, usuario, motivo.nombre);
        const posterior = M.readHistory(rec);
        const estadoNuevo = String(val(rec, 'orderstatus')) + '/' + posterior.state;
        const saved = rec.save({enableSourcing: false, ignoreMandatoryFields: false});
        const alertas = [];
        let requiereCorreo = false;

        if (action === 'approve') {
            const autorizaciones = nuevasAutorizaciones(anterior, posterior);
            // Notificar al nivel que participó en cada autorización. La
            // solicitud a la SIGUIENTE matriz sólo se adjunta al último evento.
            // Así se respeta el orden, incluso si un clic aprobó dos condiciones.
            const siguiente = M.nextStage(rec, cfg, posterior);
            autorizaciones.forEach((item, indice) => {
                const regla = M.RULES.find(r => r.code === item.code);
                const envios = N.resultado(rec, cfg, item.code, item.level,
                    'Se registró la aprobación de ' + (regla ? regla.name : item.code) +
                    ', nivel ' + item.level + '.');
                if (indice === autorizaciones.length - 1) {
                    envios.push(...N.solicitud(siguiente,
                        'La autorización anterior fue completada. Se requiere su aprobación.'));
                }
                const salida = H.registrarSeguro({
                    ordenId: saved, usuarioId: usuario, tipo: 'APROBACIÓN',
                    ciclo: posterior.cycle, condicion: item.code, nivel: item.level,
                    detalle: 'Aprobó ' + (regla ? regla.name : item.code) +
                        ', nivel ' + item.level + '.', estadoAnterior, estadoNuevo,
                    origen: 'SUITELET', envios,
                    clave: 'FUT_EVT_' + saved + '_APROBACION_C' + posterior.cycle +
                        '_COND' + item.code + '_N' + item.level
                });
                if (!salida.ok) alertas.push(item.code + '/' + item.level);
                else if (envios.length) requiereCorreo = true;
            });
        } else {
            const envios = N.resultado(rec, cfg, etapaAnterior.rule.code,
                etapaAnterior.level, 'Autorización rechazada. Motivo: ' + motivo.nombre + '.');
            const salida = H.registrarSeguro({
                ordenId: saved, usuarioId: usuario, tipo: 'RECHAZO',
                ciclo: posterior.cycle, motivoId: motivo.id,
                condicion: etapaAnterior.rule.code, nivel: etapaAnterior.level,
                detalle: 'Rechazo de ' + etapaAnterior.rule.name + ', nivel ' +
                    etapaAnterior.level + '. Motivo: ' + result.reason,
                estadoAnterior, estadoNuevo, origen: 'SUITELET', envios,
                clave: 'FUT_EVT_' + saved + '_RECHAZO_C' + posterior.cycle
            });
            if (!salida.ok) alertas.push('RECHAZO');
            else if (envios.length) requiereCorreo = true;
        }
        // Una solicitud por clic, incluso si autorizó varias condiciones.
        if (requiereCorreo) T.solicitar(action + ' OV ' + saved);
        result.historialPendiente = alertas.length > 0;
        log.audit({title: 'FUT - ' + (action === 'approve' ? 'Aprobación' : 'Rechazo'),
            details: JSON.stringify({id: saved, usuario, resultado: result,
                eventosPendientes: alertas})});
        return result;
    }

    // CIERRE FUT — dos etapas para no afirmar Closed sin verificar NetSuite.
    function processClose(id, reasonId, confirmed, expectedMode, financeConfirmed) {
        if (!M.isOn(confirmed))
            C.fail('Inicie el cierre desde el botón Cerrar.');
        const motivo=motivoActivo(reasonId);
        const cfg=C.get();
        const rec=load(id);
        const assessment=Close.validate(rec,cfg);
        Close.exigirAprobador(rec,cfg,uid(),assessment);
        if(String(expectedMode||'')!==assessment.mode)
            C.fail('La operación cambió desde que abrió el cierre. Actualice.');
        if(assessment.mode!==Close.MODES.BEFORE_APPROVAL &&
            !M.isOn(financeConfirmed))
            C.fail('Debe confirmar la revisión financiera y que no habrá más ' +
                'surtidos ni facturación desde esta orden.');
        const usuario=uid();
        const beforeHistory=M.readHistory(rec);
        const estadoAnterior=String(val(rec,'orderstatus')||'')+'/'+beforeHistory.state;
        let updated=rec;
        let saved=Number(id);
        let nativeStatus=String(val(rec,'orderstatus')||'');
        const administrative=assessment.mode===Close.MODES.BEFORE_APPROVAL;
        if(assessment.nativeLineClose) {
            // PASO 1: cerrar TODAS las líneas sin activar candado FUT.
            Close.applyNative(rec,assessment);
            saved=rec.save({enableSourcing:false,ignoreMandatoryFields:false});
            updated=load(saved);
            // NetSuite calcula el estado, no se escribe orderstatus='H'.
            // Si no es H, se detiene ANTES de marcar cierre FUT.
            try {
                Close.verifyNativeClosed(updated);
            } catch(e) {
                log.error({title:'FUT CIERRE NATIVO NO CONFIRMADO',
                    details:JSON.stringify({orden:saved,
                        estado:val(updated,'orderstatus'),
                        motivo:String(e.message||e)})});
                C.fail('Se guardó la solicitud de cierre de líneas, pero NetSuite ' +
                    'no confirmó Closed. No se aplicó el candado ni se registró ' +
                    'cierre exitoso FUT. Revise la OV antes de repetir. Detalle: ' +
                    String(e.message||e));
            }
            nativeStatus='H';
        } else if(assessment.mode===Close.MODES.RECONCILE) {
            Close.verifyNativeClosed(rec);
            nativeStatus='H';
        } else {
            // Cierre original de A: excepcionalmente solo administrativo.
            Close.apply(rec,assessment);
        }
        // PASO 2: si es cierre nativo, solo se llega aquí cuando la OV es H.
        let ultima=null;
        try {ultima=N.ultimaMatriz(updated,cfg,beforeHistory);} catch(e) {
            log.audit({title:'FUT CIERRE SIN MATRIZ',details:String(e.message||e)});
        }
        if(ultima) ultima.detalle='Cierre FUT '+assessment.mode+'. Motivo: '+motivo.nombre+'.';
        const envios=ultima?[ultima]:[];
        const h=M.readHistory(updated);
        h.state='closed';
        h.futClosure={mode:assessment.mode,by:usuario,
            at:new Date().toISOString(),reasonId:motivo.id,
            nativeConfirmed:!administrative,
            financialReviewed:!administrative && M.isOn(financeConfirmed),
            ordered:assessment.totals.ordered,
            fulfilled:assessment.totals.fulfilled,
            billed:assessment.totals.billed,
            remainder:assessment.totals.remaining,
            returns:(assessment.rmas||[]).map(x=>({
                id:x.id,number:x.number,status:x.status}))};
        M.writeHistory(updated,h);
        updated.setValue({fieldId:Close.LOCK,value:true});
        let savedFinal;
        try {savedFinal=updated.save({enableSourcing:false,ignoreMandatoryFields:false});}
        catch(e) {
            log.error({title:'FUT CIERRE NATIVO SIN BLOQUEO FINAL',
                details:JSON.stringify({orden:saved,modo:assessment.mode,
                    detalle:String(e.message||e)})});
            C.fail((administrative?'No se pudo registrar el cierre FUT. ':
                'NetSuite ya guardó Closed, pero NO se pudo registrar el candado FUT. ' +
                'Vuelva a abrir la OV y use Cerrar para completar, o solicite soporte. ')+
                'Detalle: '+String(e.message||e));
        }
        // Verificación final de ambas evidencias.
        const finalRec=load(savedFinal);
        if(!Close.isClosed(finalRec) ||
            (!administrative && String(val(finalRec,'orderstatus')||'')!=='H')) {
            log.error({title:'FUT CIERRE FINAL REQUIERE REVISION',
                details:JSON.stringify({orden:savedFinal,
                    status:val(finalRec,'orderstatus')})});
            C.fail('El guardado final no confirmó conjuntamente el estado ' +
                'nativo Closed y el candado FUT. Solicite revisión a soporte.');
        }
        nativeStatus=String(val(finalRec,'orderstatus')||'');
        const detalle='Cierre FUT con motivo '+motivo.nombre+
            '. Modalidad: '+assessment.mode+
            '. Estado nativo: '+nativeStatus+
            '. Pedido: '+assessment.totals.ordered+
            ', surtido: '+assessment.totals.fulfilled+
            ', facturado: '+assessment.totals.billed+
            '. Devoluciones: '+(assessment.rmas||[]).map(x=>x.number).join(', ')+
            '. Conciliación financiera: '+(M.isOn(financeConfirmed)?'confirmada':'no aplica')+'.';
        const salida=H.registrarSeguro({ordenId:savedFinal,usuarioId:usuario,
            tipo:'CIERRE',ciclo:h.cycle,motivoId:motivo.id,detalle,
            estadoAnterior,estadoNuevo:nativeStatus+'/closed',
            origen:'SUITELET',envios,
            clave:'FUT_EVT_'+savedFinal+'_CIERRE_C'+h.cycle});
        if(salida.ok && envios.length) T.solicitar('CIERRE OV '+savedFinal);
        log.audit({title:'FUT CIERRE COMPLETADO',details:JSON.stringify({
            orden:savedFinal,modo:assessment.mode,status:nativeStatus,
            historial:salida.ok})});
        return {closed:true,nativeStatus,administrative,
            historialPendiente:!salida.ok,cierreNativoPorRevisar:false};
    }

    function finishPopup(ctx, pending, action, operationalWarning, administrative) {
        ctx.response.setHeader({name:'Content-Type',value:'text/html; charset=UTF-8'});
        const closing=action==='close';
        const msg=operationalWarning
            ? 'El estado requiere revisión. No repita la operación.'
            : pending
                ? 'La operación se guardó, pero falló su historial. Avise a soporte.'
                : closing
                    ? administrative
                        ? 'Se registró el cierre administrativo FUT. La OV previa ' +
                            'a aprobación no cambia a Closed nativo.'
                        : 'Cierre completado. NetSuite confirmó el estado nativo ' +
                            'Closed y FUT registró el cierre definitivo.'
                    : 'Rechazo registrado. Puede cerrar esta ventana.';
        ctx.response.write('<!doctype html><html><head><meta charset="utf-8"></head>'+
            '<body style="font:14px Arial,sans-serif;padding:22px"><p>'+msg+'</p>'+
            '<script>if(window.opener&&!window.opener.closed){window.opener.location.reload();}'+
            (pending||operationalWarning?'':'window.close();')+
            '</script></body></html>');
    }

    function onRequest(ctx) {
        const request = ctx.request;
        if (request.method === 'GET') {
            const action = String(request.parameters.action || 'reject').toLowerCase();
            if (!['reject', 'close'].includes(action)) C.fail('Acción no permitida.');
            if (action === 'close' && request.parameters.confirmed !== 'T') {
                C.fail('Inicie el cierre desde el botón Cerrar de la orden.');
            }
            return actionForm(ctx, soId(request.parameters.so), action);
        }
        const headers = request.headers || {};
        const contentType = String(headers['content-type'] ||
            headers['Content-Type'] || '');
        const isJson = contentType.includes('application/json');
        let data;
        if (isJson) {
            try { data = JSON.parse(request.body || '{}'); }
            catch (e) { C.fail('Solicitud JSON inválida.'); }
        } else {
            data = {
                action: request.parameters.custpage_accion || 'reject',
                so: request.parameters.custpage_orden,
                reasonId: request.parameters.custpage_motivo_id,
                confirmed: request.parameters.custpage_confirmacion,
                expectedMode: request.parameters.custpage_modo_original,
                financeConfirmed: request.parameters.custpage_conciliacion
            };
        }
        const action = String(data.action || '').toLowerCase();
        if (!['approve', 'reject', 'close'].includes(action))
            C.fail('Acción no permitida.');
        // El cierre requiere el formulario de motivo de NetSuite.
        if (action === 'close' && isJson) {
            C.fail('Utilice el formulario de motivo de cierre de la orden.');
        }
        const id = soId(data.so);
        const result = action === 'close'
            ? processClose(id, data.reasonId, data.confirmed,
                data.expectedMode, data.financeConfirmed)
            : processApproval(id, action, data.reasonId);

        if (isJson) {
            ctx.response.setHeader({name: 'Content-Type',
                value: 'application/json; charset=UTF-8'});
            ctx.response.write(JSON.stringify({ok: true, result}));
        } else {
            finishPopup(ctx, result.historialPendiente, action,
                !!result.cierreNativoPorRevisar, !!result.administrative);
        }
    }
    return {onRequest};
});

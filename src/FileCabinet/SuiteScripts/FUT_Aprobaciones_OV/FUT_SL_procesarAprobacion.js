/**
 * @NApiVersion 2.1
 * @NScriptType Suitelet
 * FUT | Aprobar o Rechazar OV; motivos de catálogo e historial.
 * Script: customscript_fut_sl_ordenAprob
 * Deploy: customdeploy_fut_sl_ordenAprob
 */
define(['N/record', 'N/runtime', 'N/ui/serverWidget', 'N/log', 'N/search',
        './FUT_MD_configAprobaciones', './FUT_MD_motorAprobaciones',
        './FUT_MD_historialAprobaciones',
        './FUT_MD_notificaciones', './FUT_MD_dispararNotificaciones'],
    (record, runtime, ui, log, search, C, M, H, N, T) => {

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
        if (!C.applies(rec, cfg, 'initial'))
            C.fail('Esta orden no tiene habilitado el proceso de autorizaciones de esta pantalla.');
        if (String(val(rec, 'orderstatus')) !== 'A')
            C.fail('La orden ya no está pendiente. Actualice su pantalla.');
        if (M.isOn(val(rec, 'custbody_licitacion')))
            C.fail('Las órdenes de licitación usan otro flujo.');
        if (!M.checked(rec).length)
            C.fail('Esta orden no tiene condiciones comerciales pendientes de autorización.');
    }

    // Formulario de motivo para rechazo. El cierre es 100% nativo NetSuite.
    function actionForm(ctx, id) {
        const cfg = C.get();
        const rec = load(id);
        ensureAllowed(rec, cfg);
        const next = M.nextStage(rec, cfg, M.readHistory(rec));
        if (!next || next.blocked || !next.users.includes(uid())) {
            C.fail('No está autorizado para rechazar la condición pendiente.');
        }
        const form = ui.createForm({title: 'Rechazar aprobación comercial'});
        const detail = form.addField({id: 'custpage_detalle',
            label: 'Autorización', type: ui.FieldType.TEXT});
        detail.updateDisplayType({displayType: ui.FieldDisplayType.INLINE});
        detail.defaultValue = next.rule.name + ' - Nivel ' + next.level;

        const idField = form.addField({id: 'custpage_orden', label: 'Orden',
            type: ui.FieldType.TEXT});
        idField.updateDisplayType({displayType: ui.FieldDisplayType.HIDDEN});
        idField.defaultValue = String(id);
        const actionField = form.addField({id: 'custpage_accion', label: 'Acción',
            type: ui.FieldType.TEXT});
        actionField.updateDisplayType({displayType: ui.FieldDisplayType.HIDDEN});
        actionField.defaultValue = 'reject';
        const reason = form.addField({id: 'custpage_motivo_id',
            label: 'Motivo de rechazo', type: ui.FieldType.SELECT,
            source: 'customrecord_fut_apr_motivo'});
        reason.isMandatory = true;
        form.addSubmitButton({label: 'Confirmar rechazo'});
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
        if (exentoPorBase(rec, cfg)) {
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

    function finishPopup(ctx, pending) {
        ctx.response.setHeader({name: 'Content-Type',
            value: 'text/html; charset=UTF-8'});
        const msg = pending
            ? 'El rechazo se guardó, pero falló su historial. Avise a soporte.'
            : 'Rechazo registrado. Puede cerrar esta ventana.';
        ctx.response.write('<!doctype html><html><head><meta charset="utf-8"></head>' +
            '<body style="font:14px Arial,sans-serif;padding:22px"><p>' + msg + '</p>' +
            '<script>if(window.opener&&!window.opener.closed){window.opener.location.reload();}' +
            (pending ? '' : 'window.close();') +
            '</script></body></html>');
    }

    function onRequest(ctx) {
        const request = ctx.request;
        if (request.method === 'GET') {
            const action = String(request.parameters.action || 'reject').toLowerCase();
            if (action !== 'reject') C.fail('Acción no permitida. El cierre es nativo de NetSuite.');
            return actionForm(ctx, soId(request.parameters.so));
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
                reasonId: request.parameters.custpage_motivo_id
            };
        }
        const action = String(data.action || '').toLowerCase();
        if (!['approve', 'reject'].includes(action)) {
            C.fail('Acción no permitida. El cierre es nativo de NetSuite.');
        }
        const id = soId(data.so);
        const result = processApproval(id, action, data.reasonId);
        if (isJson) {
            ctx.response.setHeader({name: 'Content-Type',
                value: 'application/json; charset=UTF-8'});
            ctx.response.write(JSON.stringify({ok: true, result}));
        } else {
            finishPopup(ctx, result.historialPendiente);
        }
    }
    return {onRequest};
});

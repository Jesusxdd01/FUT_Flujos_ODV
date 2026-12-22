/**
 * @NApiVersion 2.1
 * @NScriptType ClientScript
 * FUT | Botones de aprobación/rechazo y control visual del cliente.
 * Se adjunta mediante form.clientScriptModulePath (no despliegue global).
 */
define(['N/url', 'N/https', 'N/ui/dialog'], (url, https, dialog) => {
    const scriptId = 'customscript_fut_sl_ordenAprob';
    const deploymentId = 'customdeploy_fut_sl_ordenAprob';
    let busy = false;
    const MSG_CLIENTE_EJECUTADO =
        'No es posible cambiar el cliente porque esta orden de venta ya tiene ' +
        'surtidos o facturación registrados, parciales o completos. Debe ' +
        'conservarse el cliente original para mantener la trazabilidad operativa.';

    const str = v => String(v === null || v === undefined ? '' : v).trim();

    function valorSeguro(rec, fieldId) {
        try { return rec.getValue({fieldId}); }
        catch (e) { return ''; }
    }

    function clienteProtegidoModificado(rec) {
        // El campo oculto existe sólo si el check está activo y el User
        // Event detectó ejecución o facturación en la orden guardada.
        const original = str(valorSeguro(rec, 'custpage_fut_cliente_original'));
        const actual = str(valorSeguro(rec, 'entity'));
        return !!original && original !== actual;
    }

    function actualizarBloqueoVisual(rec) {
        // No reactivar campos deshabilitados por NetSuite u otros scripts.
        // El candado ya no depende del formulario.
        if (!str(valorSeguro(rec, 'custpage_fut_cliente_original'))) return;
        try {
            const campo = rec.getField({fieldId: 'entity'});
            if (campo) campo.isDisabled = true;
        } catch (e) {
            // beforeSubmit sigue siendo la autoridad.
        }
    }

    function fieldChanged(context) {
        if (context.fieldId !== 'entity' && context.fieldId !== 'customform') return;
        actualizarBloqueoVisual(context.currentRecord);
        if (!clienteProtegidoModificado(context.currentRecord)) return;
        dialog.alert({title: 'Cambio de cliente no permitido', message: MSG_CLIENTE_EJECUTADO});
    }

    function saveRecord(context) {
        if (!clienteProtegidoModificado(context.currentRecord)) return true;
        actualizarBloqueoVisual(context.currentRecord);
        dialog.alert({title: 'Cambio de cliente no permitido', message: MSG_CLIENTE_EJECUTADO});
        return false;
    }

    function endpoint(params) {
        return url.resolveScript({scriptId, deploymentId,
            returnExternalUrl: false, params: params || {}});
    }
    function errorText(resp) {
        const raw = String(resp.body || '');
        try {
            const obj = JSON.parse(raw);
            return obj.message || (obj.error && obj.error.message) || raw.slice(0, 800);
        } catch (e) {
            return raw.replace(/<[^>]*>/g, ' ').slice(0, 800) ||
                'Error HTTP ' + resp.code;
        }
    }
    function openPopup(id, action, name, title, extraParams) {
        if (busy) return;
        const popup = window.open(endpoint(Object.assign(
            {so: String(id), action}, extraParams || {})), name,
            'width=740,height=650,resizable=yes,scrollbars=yes');
        if (!popup) {
            dialog.alert({title: 'Ventana bloqueada',
                message: 'Permita las ventanas emergentes de NetSuite para ' + title + '.'});
        }
    }
    function futAprobar(id) {
        if (busy) return;
        dialog.confirm({title: 'Autorizar orden de venta',
            message: 'Se aprobará la orden según el flujo que corresponda: ' +
                'general o comercial por matrices. ¿Continuar?'
        }).then(yes => {
            if (!yes || busy) return;
            busy = true;
            https.post.promise({url: endpoint(),
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({action: 'approve', so: String(id)})
            }).then(resp => {
                if (resp.code < 200 || resp.code >= 300) throw Error(errorText(resp));
                const data = JSON.parse(resp.body);
                if (!data.ok) throw Error(data.message || 'La aprobación no se completó.');
                if (data.result && data.result.historialPendiente) {
                    dialog.alert({title: 'Aprobación guardada con advertencia',
                        message: 'La aprobación se guardó, pero no fue posible ' +
                            'registrar su historial. Avise a soporte.'
                    }).then(() => window.location.reload());
                } else {
                    window.location.reload();
                }
            }).catch(e => dialog.alert({title: 'No se pudo aprobar',
                message: String(e.message || e)}))
                .finally(() => { busy = false; });
        });
    }
    function futRechazar(id) {
        openPopup(id, 'reject', 'futRechazo', 'registrar el rechazo');
    }
    function pageInit(context) {
        // El cliente protegido queda deshabilitado en cualquier formulario.
        actualizarBloqueoVisual(context.currentRecord);
    }
    return {pageInit, fieldChanged, saveRecord, futAprobar, futRechazar};
});

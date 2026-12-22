/**
 * @NApiVersion 2.1
 * @NScriptType UserEventScript
 * FUT | Condiciones, aprobaciones, conciliación de estados y bloqueo configurable del cliente post-ejecución o facturación.
 * Script: customscript_fut_ue_ordenAprob
 * Deploy: customdeploy_fut_ue_ordenAprob
 */
define(['N/record', 'N/runtime', 'N/error', 'N/log', 'N/ui/message', 'N/ui/serverWidget', 'N/search',
        './FUT_MD_configAprobaciones', './FUT_MD_motorAprobaciones',
        './FUT_MD_historialAprobaciones',
        './FUT_MD_notificaciones', './FUT_MD_dispararNotificaciones'],
    (record, runtime, error, log, message, serverWidget, search, C, M, H, N, T) => {

    const F = C.F;
    const eq = (a, b) => String(a === null || a === undefined ? '' : a) ===
        String(b === null || b === undefined ? '' : b);
    const is = (ctx, which) => ctx.type === ctx.UserEventType[which];
    const nonTender = rec => !M.isOn(rec.getValue({fieldId: 'custbody_licitacion'}));
    const controlled = (rec, cfg) => nonTender(rec) && C.applies(rec, cfg, 'initial');
    const reapproval = (rec, cfg) => nonTender(rec) && C.applies(rec, cfg, 'reapprove');
    const value = (rec, id) => rec.getValue({fieldId: id});

    // Sin matrices: todo usuario con acceso a la OV puede aprobar desde el botón FUT.
    // Las licitaciones conservan su flujo independiente.
    function exentoPorBase(rec, cfg) {
        return controlled(rec, cfg) && M.clienteCoincideBase(rec, cfg);
    }

    function aprobacionGeneral(rec, cfg) {
        if (!nonTender(rec) || excluido(rec, cfg)) return false;
        if (!controlled(rec, cfg)) return true;
        // PRIORIDAD ABSOLUTA: cliente con ambos valores BASE nunca solicita
        // aprobación, incluso si otros checks comerciales están encendidos.
        if (exentoPorBase(rec, cfg)) return false;
        return M.checked(rec).length === 0;
    }

    function liberarPorPerfilBase(rec, h, cfg) {
        h.state = 'approved';
        delete h.generalApproval;
        h.baseExemption = {
            terms: String(cfg.baseTerms),
            price: String(cfg.basePrice),
            at: new Date().toISOString()
        };
        M.writeHistory(rec, h);
        rec.setValue({fieldId: 'orderstatus', value: 'B'});
        rec.setValue({fieldId: F.next, value: []});
        rec.setValue({fieldId: F.level, value: null});
    }

    function iniciarAprobacionGeneral(rec, h) {
        h.state = 'active';
        h.generalApproval = {
            state: 'pending',
            requestedAt: new Date().toISOString()
        };
        M.writeHistory(rec, h);
        rec.setValue({fieldId: 'orderstatus', value: 'A'});
        rec.setValue({fieldId: F.next, value: []});
        rec.setValue({fieldId: F.level, value: null});
    }


    function loadCurrent(id) {
        return record.load({type: record.Type.SALES_ORDER, id, isDynamic: false});
    }

    // 22-dic-2026: interruptor independiente de matrices, formularios,
    // condiciones comerciales y perfil base. Sólo CONFIG_UNICA lo habilita.
    const FIELD_BLOQUEO_CLIENTE = 'custrecord_fut_cfg_lock_customer';
    const MSG_CLIENTE_EJECUTADO =
        'No es posible cambiar el cliente porque esta orden de venta ya tiene ' +
        'surtidos o facturación registrados, parciales o completos. Debe ' +
        'conservarse el cliente original para mantener la trazabilidad operativa.';
    const MSG_ERROR_VALIDACION_CLIENTE =
        'No fue posible verificar la configuración o las transacciones relacionadas ' +
        'de la orden. Por seguridad no puede modificarse el cliente hasta ' +
        'completar esta validación. Contacte a soporte.';

    function bloqueoClienteHabilitado() {
        // Leer el check directamente de la instancia oficial, sin depender
        // del resultado de C.get(), el perfil comercial o las matrices.
        const configuracion = record.load({
            type: C.CFG, id: C.getUniqueId(), isDynamic: false
        });
        const activo = value(configuracion, FIELD_BLOQUEO_CLIENTE);
        if (activo === true || activo === 'T') return true;
        if (activo === false || activo === 'F') return false;
        // Un campo inexistente/no legible NO equivale a una desactivación.
        throw new Error('No fue posible leer ' + FIELD_BLOQUEO_CLIENTE);
    }

    function hayEjecucionOFacturacion(orden) {
        if (!orden || !orden.id) return false;

        // Cantidades nativas: tanto surtido como facturación, total o parcial,
        // sin importar si la línea es inventariable o de servicios.
        try {
            const lineas = orden.getLineCount({sublistId: 'item'});
            for (let i = 0; i < lineas; i++) {
                for (const fieldId of ['quantityfulfilled', 'quantitybilled']) {
                    try {
                        const cantidad = orden.getSublistValue({
                            sublistId: 'item', fieldId, line: i
                        });
                        if (Number(cantidad || 0) > 0) return true;
                    } catch (e) { /* continuar con evidencia transaccional */ }
                }
            }
        } catch (e) {
            log.debug({title: 'FUT CLIENTE: cantidades de líneas no disponibles',
                details: String(e.message || e)});
        }

        // Mantener la protección tras una devolución: el Item Fulfillment
        // histórico sigue vinculado. Picked/Packed sin ejecución no bloquea.
        const surtido = search.create({
            type: search.Type.ITEM_FULFILLMENT,
            filters: [
                ['createdfrom', 'anyof', String(orden.id)], 'AND',
                ['mainline', 'is', 'T'], 'AND',
                ['status', 'anyof', 'ItemShip:C']
            ],
            columns: ['internalid']
        }).run().getRange({start: 0, end: 1}) || [];
        if (surtido.length) return true;

        // Facturación sin surtido (p. ej. servicios) y evidencia histórica
        // si los documentos siguen existiendo aun después de una reversión.
        // No limitar a mainline: los vínculos de factura pueden ser por línea.
        const facturacion = search.create({
            type: search.Type.TRANSACTION,
            filters: [
                ['type', 'anyof', ['CustInvc', 'CashSale']], 'AND',
                [
                    ['createdfrom', 'anyof', String(orden.id)], 'OR',
                    ['appliedtotransaction', 'anyof', String(orden.id)]
                ]
            ],
            columns: ['internalid']
        }).run().getRange({start: 0, end: 1}) || [];
        return facturacion.length > 0;
    }

    function excluido(rec, cfg) {
        return cfg.excluded.includes(String(value(rec, 'customform') || ''));
    }

    // Los formularios excluidos NO usan aprobaciones FUT ni matrices.
    // Conservar las licitaciones en su flujo independiente.
    function exentoPorFormulario(rec, cfg) {
        return nonTender(rec) && excluido(rec, cfg);
    }

    function liberarPorFormularioExcluido(rec, h, cfg) {
        h.state = 'approved';
        delete h.generalApproval;
        delete h.baseExemption;
        h.formExemption = {
            form: String(value(rec, 'customform') || ''),
            at: new Date().toISOString(),
            reason: 'FORMULARIO_EXCLUIDO'
        };
        M.writeHistory(rec, h);
        rec.setValue({fieldId: 'orderstatus', value: 'B'});
        rec.setValue({fieldId: F.next, value: []});
        rec.setValue({fieldId: F.level, value: null});
    }

    // DIAGNOSTICO TEMPORAL FUT ODV (2026-12-16).
    // Sólo CREATE de formularios iniciales o excluidos. No modifica campos,
    // no provoca otros guardados ni registra nombres o importes de la OV.
    function auditarLiberacionDirecta(ctx, rec, cfg, momento, info) {
        if (!is(ctx, 'CREATE')) return;
        try {
            const form = String(value(rec, 'customform') || '');
            const formularioExcluido = cfg.excluded.includes(form);
            const formularioInicial = cfg.initial.includes(form);
            if (!formularioExcluido && !formularioInicial) return;

            let h = {};
            let historialLegible = true;
            try {
                const raw = value(rec, F.history);
                h = raw ? JSON.parse(String(raw)) : {};
            } catch (e) { historialLegible = false; }

            const exencionFormulario = !!h.formExemption;
            const exencionBase = !!h.baseExemption;
            const debeEstarEnB = exencionFormulario || exencionBase;
            const estado = String(value(rec, 'orderstatus') || '');
            const alerta = debeEstarEnB && estado !== 'B';
            const detalle = {
                version: 'FUT_DIAG_DIRECTO_20261216',
                momento,
                ordenId: rec.id || null,
                numeroOV: String(value(rec, 'tranid') || ''),
                usuarioId: String(runtime.getCurrentUser().id),
                contexto: String(runtime.executionContext || ''),
                formularioId: form,
                formularioInicial,
                formularioExcluido,
                licitacion: M.isOn(value(rec, 'custbody_licitacion')),
                clienteId: String(value(rec, 'entity') || ''),
                terminoBaseConfigurado: String(cfg.baseTerms || ''),
                precioBaseConfigurado: String(cfg.basePrice || ''),
                terminoClienteEvaluado: info && info.terminosCliente || null,
                precioClienteEvaluado: info && info.precioCliente || null,
                coincidePerfilBase: info && typeof info.coincideBase === 'boolean'
                    ? info.coincideBase : null,
                estadoOV: estado,
                estadoHistorial: h.state || null,
                ciclo: h.cycle || null,
                exencionFormulario,
                exencionBase,
                historialLegible,
                resultado: alerta ? 'ALERTA_EXENTO_PERO_NO_B' :
                    (debeEstarEnB ? 'EXENTO_B' : 'SIN_EXENCION'),
                nota: momento === 'DESPUES_GUARDAR'
                    ? 'Lectura de afterSubmit; otro script/workflow posterior puede cambiar el estado.'
                    : undefined
            };
            log.audit({
                title: 'FUT_DIAG_DIRECTO_' + momento + (alerta ? '_ALERTA' : ''),
                details: JSON.stringify(detalle)
            });
        } catch (e) {
            // El diagnóstico nunca debe bloquear una transacción de venta.
            log.error({title: 'FUT_DIAG_DIRECTO_LOG_ERROR',
                details: String(e.message || e)});
        }
    }

    function validarCambioClientePostEjecucion(ctx, anterior) {
        if (!anterior || !(is(ctx, 'EDIT') || is(ctx, 'XEDIT'))) return;
        // XEDIT entrega registros parciales.
        if (is(ctx, 'XEDIT') && !ctx.newRecord.getFields().includes('entity')) return;
        const clienteAntes = value(anterior, 'entity');
        const clienteAhora = value(ctx.newRecord, 'entity');
        if (eq(clienteAntes, clienteAhora)) return;

        // Sólo consultar el interruptor/evidencia si realmente cambia entity.
        // No intervienen customform, licitación, términos o nivel de precio.
        let protegido = false;
        try {
            protegido = bloqueoClienteHabilitado() && hayEjecucionOFacturacion(anterior);
        } catch (e) {
            log.error({title: 'FUT CLIENTE: error de validación',
                details: JSON.stringify({orden: anterior.id,
                    mensaje: String(e.message || e)})});
            C.fail(MSG_ERROR_VALIDACION_CLIENTE);
        }
        if (protegido) C.fail(MSG_CLIENTE_EJECUTADO);
    }

    function beforeLoad(ctx) {
        // El candado visual se aplica a cualquier formulario en EDIT.
        // beforeSubmit repite la validación contra la orden persistida.
        if (is(ctx, 'EDIT')) {
            if (!ctx.newRecord.id) return;
            let rec;
            try {
                if (!bloqueoClienteHabilitado()) return;
                rec = loadCurrent(ctx.newRecord.id);
                if (!hayEjecucionOFacturacion(rec)) return;
            } catch (e) {
                // No impedir la edición de otros campos por una falla de lectura.
                // El servidor deniega únicamente un intento de cambiar entity.
                log.error({title: 'FUT CLIENTE: error en bloqueo visual',
                    details: String(e.message || e)});
                ctx.form.addPageInitMessage({
                    type: message.Type.WARNING,
                    title: 'Validación de cliente pendiente',
                    message: MSG_ERROR_VALIDACION_CLIENTE,
                    duration: 0
                });
                return;
            }

            const original = ctx.form.addField({
                id: 'custpage_fut_cliente_original',
                type: serverWidget.FieldType.TEXT, label: 'Cliente original FUT'
            });
            original.defaultValue = String(value(rec, 'entity') || '');
            original.updateDisplayType({displayType: serverWidget.FieldDisplayType.HIDDEN});
            ctx.form.clientScriptModulePath = './FUT_CS_accionesAprobacion.js';
            try {
                const campo = ctx.form.getField({id: 'entity'});
                if (campo) campo.updateDisplayType({
                    displayType: serverWidget.FieldDisplayType.DISABLED
                });
            } catch (e) {
                log.error({title: 'FUT: no se pudo deshabilitar Cliente',
                    details: String(e.message || e)});
            }
            ctx.form.addPageInitMessage({
                type: message.Type.WARNING,
                title: 'Cliente protegido por ejecución o facturación',
                message: MSG_CLIENTE_EJECUTADO,
                duration: 0
            });
            return;
        }
        if (!is(ctx, 'VIEW')) return;
        const cfg = C.get();
        // En esta cuenta customform no está disponible en ctx.newRecord en VIEW.
        const rec = loadCurrent(ctx.newRecord.id);
        const aplica = controlled(rec, cfg);

        if (exentoPorFormulario(rec, cfg)) {
            // Sin botón de aprobación FUT ni de aprobación nativa.
            // Las OV antiguas en A se regularizan al editar y guardar.
            try { ctx.form.removeButton({id: 'approve'}); } catch (e) {}
            if (String(value(rec, 'orderstatus') || '') === 'A') {
                const h = M.readHistory(rec);
                if (h.state !== 'rejected' && h.state !== 'closed') {
                    ctx.form.addPageInitMessage({
                        type: message.Type.INFORMATION,
                        title: 'Formulario excluido de aprobaciones',
                        message: 'Esta orden pertenece a un formulario sin aprobaciones FUT. ' +
                            'Para actualizar una orden anterior que quedó pendiente, ' +
                            'ábrala en edición y guárdela.',
                        duration: 0
                    });
                }
            }
            return;
        }
        const baseExento = exentoPorBase(rec, cfg);
        const general = !baseExento && aprobacionGeneral(rec, cfg);
        if (!aplica && !general) return;
        const status = String(value(rec, 'orderstatus') || '');
        if (status !== 'A' && status !== 'B') return;

        ctx.form.clientScriptModulePath = './FUT_CS_accionesAprobacion.js';
        if (status === 'A' && !baseExento) {
            if (general) {
                // También cubre OV antiguas devueltas manualmente a Pendiente.
                try { ctx.form.removeButton({id: 'approve'}); } catch (e) {}
                ctx.form.addButton({
                    id: 'custpage_fut_aprobar', label: 'Aprobar',
                    functionName: 'futAprobar(' + Number(rec.id) + ')'
                });
            } else {
                const hist = M.readHistory(rec);
                const next = M.nextStage(rec, cfg, hist);
                const usuario = String(runtime.getCurrentUser().id);
                const disponibles = M.etapasDisponibles(rec, cfg, hist, usuario);
                // El usuario puede aprobar TODAS sus condiciones pendientes en
                // un clic, sin que el nivel de otra matriz bloquee el botón.
                if (disponibles.length) {
                    ctx.form.addButton({
                        id: 'custpage_fut_aprobar', label: 'Aprobar',
                        functionName: 'futAprobar(' + Number(rec.id) + ')'
                    });
                    // Rechazar sigue sujeto a la primera etapa pendiente.
                    // No ampliar silenciosamente los permisos de rechazo.
                    if (next && !next.blocked && next.users.includes(usuario)) {
                        ctx.form.addButton({
                            id: 'custpage_fut_rechazar', label: 'Rechazar',
                            functionName: 'futRechazar(' + Number(rec.id) + ')'
                        });
                    }
                }
                if (next && next.blocked) {
                    ctx.form.addPageInitMessage({
                        type: message.Type.WARNING,
                        title: hist.state === 'rejected' ? 'Edición pendiente' :
                            'Configuración de aprobación pendiente',
                        message: next.reason,
                        duration: 0
                    });
                    log.error({title: 'FUT MATRIZ SIN APROBADORES VÁLIDOS',
                        details: JSON.stringify({orden: rec.id,
                            etapa: next.rule && next.rule.name,
                            motivo: next.reason})});
                } else if (next && !next.blocked && !next.users.includes(usuario) &&
                    !disponibles.length) {
                    ctx.form.addPageInitMessage({
                        type: message.Type.INFORMATION,
                        title: 'Aprobación pendiente de otro aprobador o nivel',
                        message: 'La siguiente autorización corresponde a ' +
                            next.rule.name + ', nivel ' + next.level + '. ' +
                            'Su usuario no está asignado a ninguna etapa pendiente ' +
                            'de esta orden.',
                        duration: 0
                    });
                    log.audit({title: 'FUT NIVEL PENDIENTE SIN ACCESO DEL USUARIO',
                        details: JSON.stringify({orden: rec.id,
                            condicion: next.rule.code,
                            nivel: next.level, usuario})});
                } else if (!next && M.checked(rec).length) {
                    ctx.form.addPageInitMessage({
                        type: message.Type.WARNING,
                        title: 'Revisar historial de aprobaciones',
                        message: 'La orden sigue pendiente, pero el motor no ' +
                            'encontró otra etapa por autorizar. Revise el historial ' +
                            'FUT y los despliegues antes de intentar otra acción.',
                        duration: 0
                    });
                }
            }
        }
    }

    function beforeSubmit(ctx) {
        const rec = ctx.newRecord;
        const old = ctx.oldRecord;
        const event = ctx.type;

        // APROBACIÓN / RECHAZO NATIVOS (incluida la aprobación masiva):
        // FUT no impone filtros de formulario, matrices, historial ni cierre.
        // Se deja a NetSuite validar los permisos y reglas estándar.
        // IMPORTANTE: también aplica a la acción nativa individual, cuando exista.
        if (is(ctx, 'APPROVE') || is(ctx, 'REJECT')) return;

        // XEDIT entrega registros parciales: validar contra la OV persistida.
        let prior = old;
        if (!is(ctx, 'CREATE') && rec.id && (is(ctx, 'XEDIT') || !prior)) {
            prior = loadCurrent(rec.id);
        }
        if (is(ctx, 'DELETE')) return;

        validarCambioClientePostEjecucion(ctx, prior);
        const cfg = C.get();

        if (is(ctx, 'XEDIT')) {
            const stored = prior || loadCurrent(rec.id);
            const cierreNativo = rec.getFields().includes('orderstatus') &&
                String(value(rec, 'orderstatus') || '') === 'H';
            // Dejar el cierre Closed/H al procesamiento estándar de NetSuite.
            if (!cierreNativo && aprobacionGeneral(stored, cfg) &&
                rec.getFields().includes('orderstatus')) {
                C.fail('Apruebe desde el botón Aprobar de la orden de venta.');
            }
            if (!controlled(stored, cfg) && !reapproval(stored, cfg)) return;
            const unsafe = new Set(['entity', 'total', 'customform', 'orderstatus',
                F.history, F.level, F.next]
                .concat(M.RULES.map(r => r.condition))
                .concat(M.RULES.flatMap(r => [r.approved].concat(r.first ? [r.first] : []))));
            if (rec.getFields().some(id => unsafe.has(id) &&
                !(cierreNativo && id === 'orderstatus'))) C.fail(
                'La edición en línea de cliente, importes, formularios o campos ' +
                'de aprobación no está permitida. Abra la OV en edición completa.');
            return;
        }
        if (!is(ctx, 'CREATE') && !is(ctx, 'EDIT')) return;

        // Evita liberar manualmente una OV que requiere aprobación general.
        if (is(ctx, 'EDIT') && prior &&
            String(value(prior, 'orderstatus') || '') === 'A' &&
            String(value(rec, 'orderstatus') || '') === 'B' &&
            aprobacionGeneral(prior, cfg)) {
            const h = M.readHistory(rec);
            const cambioHistorial = !eq(value(prior, F.history), value(rec, F.history));
            const valido = runtime.executionContext === runtime.ContextType.SUITELET &&
                cambioHistorial && h.state === 'approved' &&
                h.generalApproval && h.generalApproval.state === 'approved' &&
                !!h.generalApproval.by;
            if (!valido) C.fail('Para liberar esta orden utilice el botón Aprobar de FUT.');
        }

        const nowInit = controlled(rec, cfg);
        const nowReap = reapproval(rec, cfg);
        const previouslyControlled = old && (controlled(old, cfg) || reapproval(old, cfg));
        if (previouslyControlled && !nowInit && !nowReap) C.fail(
            'No se permite cambiar esta orden a un formulario fuera del proceso de autorización ' +
            'mediante edición ordinaria. Consulte al administrador.');
        const create = is(ctx, 'CREATE');

        // PRIORIDAD PARA FORMULARIOS EXCLUIDOS:
        // crear/guardar sin aprobación general ni matrices, cualquiera que sea
        // el cliente y aunque existan checks comerciales activos.
        // No modificar OV ya liberadas ni estados logísticos posteriores.
        if (exentoPorFormulario(rec, cfg)) {
            const nuevoEstado = String(value(rec, 'orderstatus') || '');
            const estadoAnterior = prior ? String(value(prior, 'orderstatus') || '') : '';
            const requiereLiberar = create || nuevoEstado === 'A' ||
                (estadoAnterior === 'A' && nuevoEstado === 'B');
            if (requiereLiberar) {
                const anterior = create ? M.blankHistory() : M.readHistory(prior || rec);
                // Preservar explícitamente los rechazos y cierres anteriores.
                // Un cambio de política no reabre ni autoriza esas OV de oficio.
                if (!create && ['rejected', 'closed'].includes(anterior.state)) {
                    if (estadoAnterior === 'A' && nuevoEstado === 'B') {
                        C.fail('La OV tiene historial de rechazo o cierre. ' +
                            'No se libera automáticamente; solicite revisión administrativa.');
                    }
                    return;
                }
                const h = M.resetApprovals(rec, anterior, create);
                liberarPorFormularioExcluido(rec, h, cfg);
                if (create) auditarLiberacionDirecta(ctx, rec, cfg, 'ANTES_GUARDAR');
                log.audit({title: 'FUT FORMULARIO EXCLUIDO - DIRECTO FULFILLMENT',
                    details: JSON.stringify({
                        orden: rec.id || null,
                        form: String(value(rec, 'customform') || ''),
                        estadoAnterior,
                        estadoNuevo: 'B',
                        ciclo: h.cycle,
                        evento: event
                    })
                });
            }
            return;
        }

        // Las OV fuera de las matrices se crean pendientes, aunque tengan checks activos.
        if (create && !nowInit) {
            if (aprobacionGeneral(rec, cfg)) {
                const h = M.resetApprovals(rec, M.blankHistory(), true);
                iniciarAprobacionGeneral(rec, h);
            }
            return;
        }

        // Permite reiniciar el ciclo si una OV general ya liberada vuelve a Pendiente.
        if (!create && prior &&
            String(value(prior, 'orderstatus') || '') === 'B' &&
            String(value(rec, 'orderstatus') || '') === 'A' &&
            aprobacionGeneral(rec, cfg)) {
            const h = M.resetApprovals(rec, M.readHistory(prior), false);
            iniciarAprobacionGeneral(rec, h);
            return;
        }

        if (!nowInit && !nowReap) return;
        const changed = create || (old && nowReap && M.changed(old, rec, false));
        if (changed) {
            const previous = create ? M.blankHistory() : M.readHistory(rec);
            M.resetApprovals(rec, previous, create);
            // Las condiciones comerciales se calculan únicamente para los
            // formularios que entran al flujo de matrices.
            const x = nowInit ? M.refreshConditions(rec, cfg) : null;
            // Prioridad 1: exención completa por términos Y precio base.
            // No depende del resto de checks comerciales, ni consulta matrices.
            const baseExento = nowInit && x &&
                M.coincideBase(x.terms, x.price, cfg);
            if (baseExento) {
                liberarPorPerfilBase(rec, M.readHistory(rec), cfg);
            } else if (aprobacionGeneral(rec, cfg)) {
                iniciarAprobacionGeneral(rec, M.readHistory(rec));
            } else {
                M.sync(rec, cfg, M.readHistory(rec));
            }
            if (create) auditarLiberacionDirecta(ctx, rec, cfg, 'ANTES_GUARDAR', {
                terminosCliente: x ? String(x.terms || '') : null,
                precioCliente: x ? String(x.price || '') : null,
                coincideBase: !!baseExento
            });
            log.audit({title: 'FUT Inicio/Reaprobación', details: JSON.stringify({
                id: rec.id || null, tranid: value(rec, 'tranid'), evento: event,
                ciclo: M.readHistory(rec).cycle, form: value(rec, 'customform'),
                condiciones: M.checked(rec).map(x => x.code),
                modo: baseExento ? 'EXENTO_BASE' :
                    (aprobacionGeneral(rec, cfg) ? 'GENERAL' : 'MATRICES')
            })});
            return;
        }
        // Compatibilidad con OV antiguas que quedaron pendientes por la lógica
        // previa: al abrirlas en EDIT y guardar, aplicar la exención si el
        // cliente actual coincide con ambos valores base.
        if (nowInit && prior &&
            String(value(prior, 'orderstatus') || '') === 'A' &&
            M.readHistory(prior).state !== 'rejected' &&
            exentoPorBase(rec, cfg)) {
            const h = M.resetApprovals(rec, M.readHistory(prior), false);
            liberarPorPerfilBase(rec, h, cfg);
            log.audit({title: 'FUT Exención base sobre OV existente',
                details: JSON.stringify({id: rec.id, ciclo: h.cycle})});
            return;
        }
        if (!old || !nowInit) return;
        const fromApprovalService = runtime.executionContext === runtime.ContextType.SUITELET;
        const historyChanged = !eq(value(old, F.history), value(rec, F.history));
        const approvalFields = M.RULES.flatMap(r =>
            [r.approved].concat(r.first ? [r.first] : []))
            .concat([F.level, F.next, F.reason]);
        const manualApprovalChange = approvalFields.some(fieldId =>
            !eq(value(old, fieldId), value(rec, fieldId)));
        if ((manualApprovalChange || historyChanged) &&
            !(fromApprovalService && historyChanged)) {
            C.fail('Los campos de autorización solo pueden modificarse ' +
                'mediante los botones Aprobar o Rechazar de la OV.');
        }
        const oldStatus = String(value(old, 'orderstatus') || '');
        const newStatus = String(value(rec, 'orderstatus') || '');
        if (oldStatus === 'A' && newStatus === 'B' && M.checked(rec).length &&
            !(fromApprovalService && historyChanged &&
                M.allDone(rec, cfg, M.readHistory(rec)))) {
            C.fail('No se puede liberar la orden: faltan validaciones del ' +
                'proceso comercial. Apruebe desde la propia orden.');
        }
    }

    // Únicamente para describir el correo de reaprobación.
    // No modifica qué cambios disparan el reinicio: esa regla permanece
    // centralizada en M.changed() y conserva el comportamiento aprobado.
    function resumenCamposEditados(anterior, actual) {
        const cambios = [];
        const agregar = etiqueta => {
            if (!cambios.includes(etiqueta)) cambios.push(etiqueta);
        };
        const normalizar = v => v === null || v === undefined ? '' : String(v).trim();
        const diferentes = (a, b) => normalizar(a) !== normalizar(b);
        try {
            if (diferentes(value(anterior, 'entity'), value(actual, 'entity'))) {
                agregar('cliente');
            }
            if (diferentes(value(anterior, 'total'), value(actual, 'total'))) {
                agregar('importe total');
            }
            if (M.RULES.some(r => diferentes(value(anterior, r.condition),
                    value(actual, r.condition)))) {
                agregar('condiciones comerciales');
            }
            const antes = anterior.getLineCount({sublistId: 'item'});
            const despues = actual.getLineCount({sublistId: 'item'});
            if (antes !== despues) {
                agregar('líneas de artículos');
            } else {
                const camposLinea = [
                    {id: 'item', texto: 'artículos'},
                    {id: 'quantity', texto: 'cantidades'},
                    {id: 'rate', texto: 'precios unitarios'},
                    {id: 'price', texto: 'niveles de precio'},
                    {id: 'amount', texto: 'importes de líneas'}
                ];
                for (const campo of camposLinea) {
                    for (let linea = 0; linea < despues; linea++) {
                        const antesVal = anterior.getSublistValue({
                            sublistId: 'item', fieldId: campo.id, line: linea
                        });
                        const despuesVal = actual.getSublistValue({
                            sublistId: 'item', fieldId: campo.id, line: linea
                        });
                        if (diferentes(antesVal, despuesVal)) {
                            agregar(campo.texto);
                            break;
                        }
                    }
                }
            }
        } catch (e) {
            log.debug({title: 'Resumen de cambios no disponible',
                details: String(e.message || e)});
        }
        return cambios.join(', ');
    }

    // PRUEBA SANDBOX: conciliar el estado nativo contra una decision FUT ya
    // documentada en el historial. No depende de un ID fijo de formulario.
    // No interviene en licitaciones, rechazos, cierres ni decisiones ambiguas.
    function decisionEstadoFut(rec, cfg, historial) {
        if (!nonTender(rec)) return null;
        if (historial.state === 'closed' || historial.state === 'rejected') return null;
        const formulario = String(value(rec, 'customform') || '');
        const esExcluido = cfg.excluded.includes(formulario);
        const esInicial = controlled(rec, cfg);

        // 1. Formulario excluido: cualquier cliente, sin matrices FUT.
        if (historial.state === 'approved' && esExcluido &&
            historial.formExemption &&
            String(historial.formExemption.form || '') === formulario &&
            historial.formExemption.reason === 'FORMULARIO_EXCLUIDO') {
            return {estado: 'B', motivo: 'EXENCION_FORMULARIO'};
        }

        // 2. Formulario restringido: Contado + Precio publico GENERAL.
        // Validamos el marcador guardado Y el perfil actual del cliente; la
        // existencia de otros checks comerciales no cancela esta exencion.
        if (historial.state === 'approved' && esInicial && !esExcluido &&
            historial.baseExemption &&
            String(historial.baseExemption.terms || '') === String(cfg.baseTerms || '') &&
            String(historial.baseExemption.price || '') === String(cfg.basePrice || '') &&
            M.clienteCoincideBase(rec, cfg)) {
            return {estado: 'B', motivo: 'EXENCION_PERFIL_BASE'};
        }

        // 3. Con autorizaciones PENDIENTES: impedir persistencia accidental en B.
        // Solamente con estado active y evidencia explicita del proceso FUT.
        if (historial.state === 'active' && !esExcluido) {
            if (historial.generalApproval &&
                historial.generalApproval.state === 'pending' &&
                aprobacionGeneral(rec, cfg)) {
                return {estado: 'A', motivo: 'APROBACION_GENERAL_PENDIENTE'};
            }
            if (esInicial && !historial.baseExemption &&
                !historial.formExemption && M.checked(rec).length > 0) {
                return {estado: 'A', motivo: 'MATRICES_PENDIENTES'};
            }
        }
        // Sin historial concluyente: nunca forzar aprobacion ni liberacion.
        return null;
    }

    function conciliarEstadoFut(ctx, rec, cfg) {
        if (!is(ctx, 'CREATE') && !is(ctx, 'EDIT')) return {intentado: false};
        const actual = String(value(rec, 'orderstatus') || '');
        // No tocar ordenes surtidas, facturadas, cerradas o canceladas.
        if (actual !== 'A' && actual !== 'B') return {intentado: false};

        let historial;
        let decision;
        try {
            historial = M.readHistory(rec);
            decision = decisionEstadoFut(rec, cfg, historial);
        } catch (e) {
            // Un error de lectura o de validacion de perfil comercial
            // no debe impedir el registro de historial/notificaciones FUT.
            log.error({title: 'FUT_CONCILIACION_ESTADO_ERROR',
                details: JSON.stringify({ordenId: rec.id,
                    formulario: String(value(rec, 'customform') || ''),
                    fase: 'VALIDACION', codigo: e.name || '',
                    mensaje: String(e.message || e)})});
            return {intentado: false};
        }
        if (!decision || actual === decision.estado) return {intentado: false};

        const id = rec.id;
        const formulario = String(value(rec, 'customform') || '');
        const ciclo = historial.cycle || null;
        const historialOriginal = String(value(rec, F.history) || '');
        const detalleBase = {
            ordenId: id,
            formulario,
            evento: is(ctx, 'CREATE') ? 'CREATE' : 'EDIT',
            motivo: decision.motivo,
            estadoOriginal: actual,
            estadoEsperado: decision.estado,
            ciclo
        };
        log.audit({title: 'FUT_CONCILIACION_ESTADO_INICIO',
            details: JSON.stringify(detalleBase)});

        try {
            // Segunda operacion sobre la OV persistida. No actualizar
            // historial, matriz, cliente, importes ni campos de cierre.
            rec.setValue({fieldId: 'orderstatus', value: decision.estado});
            const idGuardado = rec.save({
                enableSourcing: false,
                ignoreMandatoryFields: false
            });
            const verificado = loadCurrent(idGuardado || id);
            const estadoFinal = String(value(verificado, 'orderstatus') || '');
            const mismoHistorial =
                String(value(verificado, F.history) || '') === historialOriginal;
            const result = Object.assign({}, detalleBase, {
                estadoPersistido: estadoFinal,
                historialIntacto: mismoHistorial
            });
            if (estadoFinal === decision.estado && mismoHistorial) {
                log.audit({title: 'FUT_CONCILIACION_ESTADO_OK',
                    details: JSON.stringify(result)});
            } else {
                log.error({title: 'FUT_CONCILIACION_ESTADO_NO_CONFIRMADO',
                    details: JSON.stringify(result)});
            }
        } catch (e) {
            // No volver a intentar ni ocultar la OV ya creada.
            log.error({title: 'FUT_CONCILIACION_ESTADO_ERROR',
                details: JSON.stringify(Object.assign({}, detalleBase, {
                    codigo: e.name || '', mensaje: String(e.message || e)
                }))});
        }
        return {intentado: true};
    }

    // AUDITORÍA FUT DE ACCIONES NATIVAS (18-dic-2026).
    // Observa el cambio ya persistido. No altera estado, líneas, autorizaciones,
    // ciclos, permisos, motivos ni la mecánica estándar de NetSuite.
    // Se ejecuta para todos los formularios, incluidos los excluidos 100/151.
    function registrarEstadoTerminalNativo(ctx, rec) {
        const eventoCancel = is(ctx, 'CANCEL');
        const eventoEdit = is(ctx, 'EDIT') || is(ctx, 'XEDIT');
        if (!eventoCancel && !eventoEdit) return;

        const estado = String(value(rec, 'orderstatus') || '');
        const esCancelacion = estado === 'C' && (eventoCancel || eventoEdit);
        const esCierre = estado === 'H' && eventoEdit;
        if (!esCancelacion && !esCierre) return;

        let previo = '';
        try {
            if (ctx.oldRecord) {
                previo = String(value(ctx.oldRecord, 'orderstatus') || '');
            }
        } catch (e) {
            // Un evento XEDIT puede entregar sólo ciertos campos.
            log.debug({title: 'FUT NATIVO estado anterior no disponible',
                details: String(e.message || e)});
        }
        // El evento CANCEL explícito prevalece incluso si NetSuite entrega
        // una fotografía parcial. En EDIT/XEDIT sólo registrar la transición.
        if (!eventoCancel && previo === estado) return;

        const ordenId = Number(rec.id);
        const tipo = esCancelacion ? 'CANCELACIÓN' : 'CIERRE';
        const sufijo = esCancelacion ? 'CANCELACION_NATIVA' : 'CIERRE_NATIVO';
        let ciclo = 1;
        let estadoFut = 'sin_historial';
        try {
            const historia = M.readHistory(rec);
            ciclo = Number(historia.cycle) || 1;
            estadoFut = String(historia.state || 'sin_historial');
        } catch (e) {
            // La auditoría nativa no depende de que la OV tenga un historial
            // FUT legible; no alterar el cierre/cancelación ya ejecutados.
            log.error({title: 'FUT HISTORIAL NATIVO: lectura de ciclo',
                details: JSON.stringify({ordenId, error: String(e.message || e)})});
        }

        const descripcion = esCancelacion
            ? 'Cancelación nativa de NetSuite: orden cancelada antes de completar su aprobación.'
            : 'Cierre nativo de NetSuite: orden cerrada mediante la funcionalidad estándar.';
        const clave = 'FUT_EVT_' + ordenId + '_' + sufijo;
        // El externalid del módulo H mantiene una clave única por OV/tipo;
        // repetir una edición no debe generar registros duplicados.
        const resultado = H.registrarSeguro({
            ordenId,
            usuarioId: runtime.getCurrentUser().id,
            tipo,
            ciclo,
            detalle: descripcion + ' Evento: ' + String(ctx.type) +
                '. Estado de autorizaciones FUT al registrar: ' + estadoFut + '.',
            estadoAnterior: (previo || 'NO DISPONIBLE') + '/' + estadoFut,
            estadoNuevo: estado + '/' + estadoFut,
            origen: 'USER_EVENT_NATIVO',
            envios: [],
            clave
        });
        if (!resultado.ok) {
            log.error({title: 'FUT HISTORIAL NATIVO PENDIENTE',
                details: JSON.stringify({ordenId, tipo, clave,
                    mensaje: resultado.mensaje,
                    nota: 'Verificar la lista customlist_fut_apr_evento y el externalid único.'})});
        } else {
            log.audit({title: 'FUT HISTORIAL NATIVO OK',
                details: JSON.stringify({ordenId, tipo, clave, evento: ctx.type,
                    estadoAnterior: previo || null, estadoFinal: estado})});
        }
    }

    function afterSubmit(ctx) {
        const esFlujoAprobacion = is(ctx, 'CREATE') || is(ctx, 'EDIT');
        const esAuditoriaNativa = is(ctx, 'CANCEL') || is(ctx, 'EDIT') || is(ctx, 'XEDIT');
        if (!esFlujoAprobacion && !esAuditoriaNativa) return;
        try {
            const id = ctx.newRecord.id;
            let rec = loadCurrent(id);
            // Registrar primero la transición terminal, antes de cualquier
            // retorno para formularios excluidos o flujos no controlados.
            if (esAuditoriaNativa) registrarEstadoTerminalNativo(ctx, rec);
            if (!esFlujoAprobacion) return;
            const cfg = C.get();
            auditarLiberacionDirecta(ctx, rec, cfg, 'DESPUES_GUARDAR');
            const correccion = conciliarEstadoFut(ctx, rec, cfg);
            // Los logs de historial y notificaciones deben usar el estado
            // realmente persistido tras la posible segunda escritura.
            if (correccion.intentado) rec = loadCurrent(id);
            if (!controlled(rec, cfg) && !reapproval(rec, cfg)) return;
            const create = is(ctx, 'CREATE');
            const actual = M.readHistory(rec);
            const anterior = create ? null : M.readHistory(ctx.oldRecord);
            if (!create && actual.cycle <= anterior.cycle) return;
            const tipo = create ? 'INICIO' : 'REAPROBACIÓN';
            if (actual.baseExemption && actual.state === 'approved') {
                // Exención automática: sin solicitudes ni resultados por matriz.
                const salida = H.registrarSeguro({
                    ordenId: id, usuarioId: runtime.getCurrentUser().id,
                    tipo, ciclo: actual.cycle,
                    detalle: 'Liberación automática por coincidencia de términos y ' +
                        'nivel de precio base. No se solicitaron aprobaciones por matrices.',
                    estadoAnterior: create ? 'SIN REGISTRO' :
                        String(value(ctx.oldRecord, 'orderstatus') || '') + '/' + anterior.state,
                    estadoNuevo: String(value(rec, 'orderstatus') || '') + '/' + actual.state,
                    origen: 'USER_EVENT', envios: [], errorNotificacion: '',
                    clave: 'FUT_EVT_' + id + '_EXENTO_BASE_C' + actual.cycle
                });
                if (!salida.ok) log.error({title:'Historial de exención pendiente',
                    details:JSON.stringify({orden:id,error:salida.mensaje})});
                return;
            }
            const estadoAnterior = create ? 'SIN REGISTRO' :
                String(value(ctx.oldRecord, 'orderstatus') || '') + '/' + anterior.state;
            const camposEditados = create ? '' : resumenCamposEditados(ctx.oldRecord, rec);
            const detalle = create
                ? 'Inicio del proceso comercial. Condiciones: ' +
                    (M.checked(rec).map(r => r.name).join(', ') || 'ninguna')
                : 'Se modificaron datos comerciales y se reiniciaron las autorizaciones.' +
                    (camposEditados ? ' Cambios detectados: ' + camposEditados + '.' : '') +
                    ' Condiciones actuales: ' +
                    (M.checked(rec).map(r => r.name).join(', ') || 'ninguna');
            // La solicitud se limita a la primera matriz/etapa pendiente.
            // No se anticipan correos a condiciones posteriores.
            const next = M.nextStage(rec, cfg, actual);
            const envios = N.solicitud(next,
                create ? 'La orden requiere autorización.' :
                    'Se modificaron datos comerciales y se reiniciaron las autorizaciones.');
            const errorNotificacion = M.checked(rec).length && !envios.length
                ? (next && next.blocked ? next.reason :
                    'No se identificó una matriz pendiente para notificar.') : '';
            const salida = H.registrarSeguro({
                ordenId: id, usuarioId: runtime.getCurrentUser().id, tipo,
                ciclo: actual.cycle, detalle, estadoAnterior,
                estadoNuevo: String(value(rec, 'orderstatus') || '') + '/' + actual.state,
                origen: 'USER_EVENT', envios, errorNotificacion,
                clave: 'FUT_EVT_' + id + '_' + (create ? 'INICIO' : 'REAPROBACION') +
                    '_C' + actual.cycle
            });
            if (salida.ok && envios.length) {
                // Solicita el envío después de guardar OV + historial. La
                // respuesta al usuario NO espera a la entrega de correos.
                T.solicitar(tipo + ' OV ' + id + ' evento ' + salida.id);
            }
            if (!salida.ok) log.error({title: 'Registro de notificación pendiente',
                details: JSON.stringify({orden: id, tipo, error: salida.mensaje})});
        } catch (e) {
            log.error({title: 'FUT HISTORIAL AFTERSUBMIT', details: String(e.message || e)});
        }
    }
    return {beforeLoad, beforeSubmit, afterSubmit};
});

/**
 * @NApiVersion 2.1
 * @NModuleScope SameAccount
 * FUT | Cierre definitivo. Compatible con flujos FUT previos y cierre de OV
 * posterior a surtido y devolución con confirmación nativa Closed.
 *
 * No crea facturas, recepciones, notas de credito ni reembolsos.
 * Antes del cierre nativo valida cobertura financiera; si no se confirma
 * Closed no graba el candado FUT ni registra cierre exitoso.
 */
define(['N/search', 'N/record', 'N/runtime',
        './FUT_MD_configAprobaciones', './FUT_MD_motorAprobaciones',
        './FUT_MD_notificaciones'],
    (search, record, runtime, C, M, N) => {

    const LOCK = 'custbody_fut_cerrada';
    const MODES = Object.freeze({
        BEFORE_APPROVAL: 'ANTES_APROBACION',
        ORIGINAL_NATIVE: 'NATIVO_SIN_OPERACION',
        REMAINING: 'REMANENTE_POST_SURTIDO',
        RETURNED: 'FINALIZACION_POR_DEVOLUCION',
        FULL: 'CIERRE_POST_SURTIDO_SIN_REMANENTE',
        RECONCILE: 'CONSOLIDAR_CIERRE_NATIVO'
    });
    const EPS = 0.000001;
    const val = (rec, id) => rec.getValue({fieldId: id});
    const isClosed = rec => M.isOn(val(rec, LOCK));
    const n = (v, name) => {
        const x = Number(v == null || v === '' ? 0 : v);
        if (!Number.isFinite(x) || x < -EPS) C.fail('Cantidad operativa no valida: ' + name);
        return Math.max(0, x);
    };
    const norm = x => String(x == null ? '' : x).toLowerCase().replace(/[^a-z]/g, '');
    const isAdmin = () => String(runtime.getCurrentUser().role) === '3';

    // Texto comercial legible en los bloqueos del cierre. Nunca se usa el
    // Internal ID como etiqueta visible. No cambia la evaluación financiera.
    function nombreArticulo(rec, itemId, linea) {
        let codigo = '';
        let descripcion = '';
        try {
            // Solo se consulta en artículos con incidencias; no en cada línea.
            const datos = search.lookupFields({
                type: search.Type.ITEM,
                id: Number(itemId),
                columns: ['itemid', 'displayname']
            });
            codigo = String(datos.itemid || '').trim();
            descripcion = String(datos.displayname || '').trim();
        } catch (e) {
            // Algunas cuentas restringen consultar el catálogo desde el script.
            // Si falla, recurrimos al texto del artículo en la propia OV.
        }
        if (!codigo) {
            try {
                codigo = String(rec.getSublistText({
                    sublistId:'item', fieldId:'item', line:linea
                }) || '').trim();
            } catch (e) {}
        }
        if (codigo && descripcion && codigo !== descripcion)
            return codigo + ' - ' + descripcion;
        return descripcion || codigo || 'línea ' + (linea + 1);
    }

    function linesInfo(rec) {
        const count = rec.getLineCount({sublistId:'item'});
        if (!count) C.fail('Esta OV no tiene lineas para procesar.');
        const fields = new Set(rec.getSublistFields({sublistId:'item'}));
        if (!fields.has('isclosed') || !fields.has('quantity')) {
            C.fail('No estan disponibles los campos de cantidad y cierre de lineas.');
        }
        // En formularios legacy pueden faltar columnas informativas. En cierres
        // con surtido real sí son indispensables; para cierres originales A/B
        // se comprueban además las transacciones relacionadas.
        const hasQtyData=fields.has('quantityfulfilled') && fields.has('quantitybilled');
        const rows=[];
        const totals={ordered:0,fulfilled:0,billed:0,remaining:0,packedPending:0};
        for (let i=0;i<count;i++) {
            const q = id => n(rec.getSublistValue({sublistId:'item',fieldId:id,line:i}), id+' linea '+(i+1));
            const ordered=q('quantity');
            const fulfilled=hasQtyData ? q('quantityfulfilled') : 0;
            const billed=hasQtyData ? q('quantitybilled') : 0;
            const closed=M.isOn(rec.getSublistValue({sublistId:'item',fieldId:'isclosed',line:i}));
            if (fulfilled>ordered+EPS) C.fail('La linea '+(i+1)+' tiene mas surtido que solicitado. Revise la OV.');
            const remaining=closed ? 0 : Math.max(0,ordered-fulfilled);
            const picked=fields.has('quantitypicked') ? q('quantitypicked') : 0;
            const packed=fields.has('quantitypacked') ? q('quantitypacked') : 0;
            // Si existe pick/pack superior al surtido aun hay un proceso de almacen en curso.
            const packedPending=Math.max(0,picked-fulfilled,packed-fulfilled);
            const item=String(rec.getSublistValue({sublistId:'item',fieldId:'item',line:i})||'');
            rows.push({i,item,ordered,fulfilled,billed,remaining,closed,packedPending});
            totals.ordered+=ordered; totals.fulfilled+=fulfilled;
            totals.billed+=billed; totals.remaining+=remaining;
            totals.packedPending+=packedPending;
        }
        return {count,fields,rows,totals,hasQtyData};
    }

    function findDocs(createdFrom, typeNames, max=75) {
        const columns=['internalid','tranid','statusref'];
        const out=[];
        const filters=[['createdfrom','anyof',String(createdFrom)],'AND',
            ['type','anyof',typeNames],'AND',['mainline','is','T']];
        try {
            search.create({type:search.Type.TRANSACTION,filters,columns})
                .run().each(row=>{
                    out.push({id:String(row.id),
                        number:String(row.getValue({name:'tranid'})||row.id),
                        status:String(row.getValue({name:'statusref'})||''),
                        statusText:String(row.getText({name:'statusref'})||'')});
                    if(out.length>=max) C.fail('Se supero el limite de documentos relacionados. Revisar manualmente.');
                    return true;
                });
        } catch(e) {
            C.fail('No se pudo comprobar la existencia y estado de documentos relacionados. ' +
                'Valide los permisos del Suitelet. Detalle: '+String(e.message||e));
        }
        return out;
    }

    function statusKind(doc) {
        const s=norm(doc.statusText)+' '+norm(doc.status);
        if(s.includes('pending') || s.includes('pendiente') ||
           s.includes('partially') || s.includes('parcial') ||
           s.includes('approval') || s.includes('aprobacion') ||
           s.includes('receipt') || s.includes('porrecibir') ||
           (s.includes('refund') && !s.includes('refunded')) ||
           (s.includes('reembolso') && !s.includes('reembolsad'))) {
            return 'PENDIENTE';
        }
        if(s.includes('refunded') || s.includes('reembolsada') ||
           s.includes('reembolsado')) return 'REFUNDED';
        if(s.includes('closed') || s.includes('cerrada') ||
           s.includes('cerrado')) return 'CLOSED';
        if(s.includes('cancel')) return 'CANCELLED';
        return 'DESCONOCIDO';
    }

    function rmaLines(rmaId) {
        const rec=record.load({type:record.Type.RETURN_AUTHORIZATION,id:Number(rmaId),isDynamic:false});
        const qty={};
        for(let i=0, count=rec.getLineCount({sublistId:'item'});i<count;i++) {
            const id=String(rec.getSublistValue({sublistId:'item',fieldId:'item',line:i})||'');
            if(!/^\d+$/.test(id)) continue;
            const v=Math.abs(Number(rec.getSublistValue({sublistId:'item',fieldId:'quantity',line:i})||0));
            if(!Number.isFinite(v)) C.fail('Cantidad de RMA no valida para '+rmaId);
            qty[id]=(qty[id]||0)+v;
        }
        return qty;
    }

    function itemReceiptQty(rmaId) {
        // Buscar recibos desde la RMA, NO desde la OV. Solo lineas de articulo.
        const qty={};
        let count=0;
        const ids=[];
        search.create({type:search.Type.TRANSACTION,
            filters:[['createdfrom','anyof',String(rmaId)],'AND',
                ['type','anyof','ItemRcpt'],'AND',['mainline','is','F'],'AND',
                ['taxline','is','F'],'AND',['shipping','is','F']],
            columns:['internalid','item','quantity']}).run().each(row=>{
                const id=String(row.getValue({name:'item'})||'');
                if(!/^\d+$/.test(id)) return true;
                const value=Math.abs(Number(row.getValue({name:'quantity'})||0));
                if(!Number.isFinite(value)) C.fail('Cantidad de recibo no valida.');
                qty[id]=(qty[id]||0)+value;
                if(!ids.includes(String(row.id))) ids.push(String(row.id));
                if(++count>1000) C.fail('Demasiadas lineas de recepcion de devolucion; revision manual necesaria.');
                return true;
            });
        return {qty,ids};
    }

    function returnsAssessment(rec, info) {
        const rmas=findDocs(rec.id,['RtnAuth']);
        if(!rmas.length) return {rmas:[],confirmed:false,returnQty:{},summary:'Sin devoluciones'};
        const returned={};
        const summary=[];
        const receiptIds=[];
        for(const rma of rmas) {
            const kind=statusKind(rma);
            if(kind!=='CLOSED' && kind!=='REFUNDED') {
                C.fail('La devolucion '+rma.number+' tiene estado '+
                    (rma.statusText||rma.status||'sin identificar')+
                    '. Complete su recepcion y tratamiento financiero antes de cerrar la OV.');
            }
            // Refunded acredita el proceso financiero de la RMA, pero no demuestra
            // recepción física si se permite Refund in Advance of Receipt.
            // Closed solo significa líneas cerradas; exige Item Receipt.
            const allowedQty=kind==='REFUNDED' ? rmaLines(rma.id) : itemReceiptQty(rma.id).qty;
            if(kind==='CLOSED' && !Object.values(allowedQty).some(q=>q>EPS)) {
                C.fail('La devolucion '+rma.number+' esta Closed pero no se identifico ' +
                    'un Item Receipt relacionado. Closed NO confirma recepcion.');
            }
            const receipt = kind==='REFUNDED' ? null : itemReceiptQty(rma.id);
            if(receipt) receiptIds.push(...receipt.ids);
            Object.keys(allowedQty).forEach(item=>{ returned[item]=(returned[item]||0)+allowedQty[item]; });
            summary.push({id:rma.id,number:rma.number,status:kind});
        }
        // No exigimos devolución total de todo lo surtido: una OV puede
        // tener mercancía que el cliente conservó, y esa parte requiere cobro.
        // El control financiero por artículo se efectúa en assess().
        return {rmas:summary,confirmed:true,returnQty:returned,receiptIds,
            summary:summary.map(x=>x.number+' ['+x.status+']').join(', ')};
    }

    function assertRelatedTransactionsAbsent(soId) {
        const docs=findDocs(soId,['ItemShip','CustInvc','CashSale','PurchOrd']);
        if(docs.length) C.fail('Ya existen operaciones de surtido, facturacion o compras ' +
            'relacionadas. No procede el cierre sin movimientos.');
    }

    // Preview sin efectos: permite mostrar el botón y explicar bloqueos de
    // facturación/devolución sin ocultarlo silenciosamente.
    function assess(rec,cfg) {
        if(M.isOn(val(rec,'custbody_licitacion')))
            C.fail('Las licitaciones utilizan un flujo de cierre independiente.');
        if(isClosed(rec)) C.fail('La OV ya tiene cierre definitivo FUT.');
        const form=String(val(rec,'customform')||'');
        if(!(C.applies(rec,cfg,'initial') || cfg.excluded.includes(form)))
            C.fail('El formulario no está habilitado para cierre FUT.');
        const status=String(val(rec,'orderstatus')||'');
        const info=linesInfo(rec);
        const blockers=[];
        let mode='';
        let rmas=[];
        let returnQty={};
        const documents=[];

        // Una OV que quedó nativamente Closed pero sin candado puede
        // finalizar la segunda etapa del cierre (recuperación controlada).
        if(status==='H') {
            if(info.rows.some(row=>!row.closed))
                C.fail('La OV presenta estado Closed, pero tiene líneas abiertas.');
            mode=MODES.RECONCILE;
            return {mode,status,count:info.count,nativeLineClose:false,
                rows:info.rows,totals:info.totals,rmas:[],blockers:[],
                requiresFinanceReview:true,financialReviewed:false,
                summary:'NetSuite ya muestra Closed. Confirmar cierre FUT y conciliación.'};
        }

        if(status==='A') {
            // Se conserva el caso original: el cierre en A es administrativo.
            // NetSuite no ofrece el cierre nativo ordinario de una OV sin aprobar.
            if(!C.applies(rec,cfg,'initial') || info.totals.fulfilled>EPS)
                C.fail('No se permite cierre de OV en A con surtido o formulario no controlado.');
            assertRelatedTransactionsAbsent(rec.id);
            if(info.totals.packedPending>EPS || info.totals.billed>EPS)
                C.fail('La orden ya registra preparación o facturación.');
            mode=MODES.BEFORE_APPROVAL;
            return {mode,status,count:info.count,nativeLineClose:false,
                rows:info.rows,totals:info.totals,rmas:[],blockers:[],
                requiresFinanceReview:false,
                summary:'Cierre FUT administrativo de OV pendiente de aprobación. ' +
                    'El estado nativo A no se fuerza a Closed.'};
        }
        if(!['B','D','E','F'].includes(status))
            C.fail('El estado '+status+' no admite el cierre nativo FUT. ' +
                'Se soportan órdenes pendientes de ejecución, parcialmente surtidas ' +
                'y pendientes de facturación.');
        if(!info.hasQtyData)
            C.fail('No se pudieron consultar cantidades surtidas y facturadas por línea.');
        if(info.totals.packedPending>EPS)
            blockers.push('Hay picking/packing sin terminar o revertir.');

        // Devoluciones pueden ser parciales o completas. No se exige devolver
        // todo lo surtido; se exige resolver el tratamiento financiero.
        let returns={rmas:[],returnQty:{}};
        try { returns=returnsAssessment(rec,null); }
        catch(e) { blockers.push(String(e.message||e)); }
        rmas=returns.rmas;
        returnQty=returns.returnQty||{};
        if(info.totals.fulfilled<=EPS && !rmas.length)
            mode=MODES.ORIGINAL_NATIVE;
        else if(info.totals.remaining>EPS)
            mode=MODES.REMAINING;
        else
            mode=rmas.length ? MODES.RETURNED : MODES.FULL;

        // Por cada artículo: la cantidad que no volvió al negocio debe estar
        // facturada. Una cantidad devuelta sin facturar requiere comprobación
        // financiera expresa. Se contabiliza por artículo para órdenes con
        // múltiples líneas del mismo SKU.
        const byItem={};
        for(const row of info.rows) {
            if(!/^\d+$/.test(row.item)) {
                if(row.fulfilled>row.billed+EPS)
                    blockers.push('Línea '+(row.i+1)+': surtido sin facturar y sin ' +
                        'identificador de artículo verificable.');
                continue;
            }
            const item=byItem[row.item]||(byItem[row.item]={fulfilled:0,billed:0, linea:row.i});
            item.fulfilled+=row.fulfilled;item.billed+=row.billed;
        }
        for(const itemId of Object.keys(byItem)) {
            const x=byItem[itemId];
            const returned=returnQty[itemId]||0;
            // Consultar nombre solo cuando hay un bloqueo que mostrar.
            if(returned>x.fulfilled+EPS) {
                const articulo=nombreArticulo(rec,itemId,x.linea);
                blockers.push('Artículo '+articulo+': la devolución reportada ('+returned+
                    ') supera la cantidad surtida ('+x.fulfilled+').');
                continue;
            }
            const kept=Math.max(0,x.fulfilled-returned);
            if(x.billed+EPS<kept) {
                const articulo=nombreArticulo(rec,itemId,x.linea);
                blockers.push('Artículo '+articulo+': hay '+(kept-x.billed)+
                    ' unidad(es) entregada(s), no devuelta(s) y sin facturar. ' +
                    'Revise la facturación de la mercancía conservada y el ' +
                    'crédito/reembolso ya registrado por la devolución antes del cierre.');
            }
        }
        // Las órdenes de compra de drop ship / special order pueden quedar
        // operativamente activas tras el cierre: deben revisarse antes.
        try {
            const purchaseDocs=findDocs(rec.id,['PurchOrd']);
            for(const po of purchaseDocs) {
                if(!['CLOSED','CANCELLED'].includes(statusKind(po)))
                    blockers.push('Existe OC relacionada '+po.number+
                        ' sin estado terminal; revisar drop ship/special order.');
            }
        } catch(e) { blockers.push(String(e.message||e)); }
        const totalReturned=Object.values(returnQty).reduce((a,b)=>a+b,0);
        const summary='Cierre nativo de todas las líneas abiertas. Solicitadas: '+
            info.totals.ordered+'; surtidas: '+info.totals.fulfilled+
            '; facturadas: '+info.totals.billed+'; devueltas comprobadas: '+
            totalReturned+'; sin surtir: '+info.totals.remaining+'.';
        return {mode,status,count:info.count,nativeLineClose:true,
            rows:info.rows,totals:info.totals,rmas,
            blockers,requiresFinanceReview:info.totals.fulfilled>EPS||rmas.length>0,
            summary,returnQty};
    }

    function validate(rec,cfg) {
        const assessment=assess(rec,cfg);
        if(assessment.blockers.length) C.fail('Cierre nativo no disponible: '+
            assessment.blockers.join(' | '));
        return assessment;
    }

    // Validar cierre nativo guardado antes de aplicar el candado y
    // antes de registrar un evento de cierre definitivo.
    function verifyNativeClosed(rec) {
        const status=String(val(rec,'orderstatus')||'');
        if(status!=='H') C.fail('El estado nativo de la OV no es Closed (H): '+status+
            '. No se aplicará candado FUT. Revisar líneas y facturación.');
        const info=linesInfo(rec);
        const open=info.rows.filter(r=>!r.closed);
        if(open.length) C.fail('La OV está en estado Closed, pero siguen abiertas ' +
            'las líneas: '+open.map(r=>r.i+1).join(', '));
        return {status,rows:info.rows,totals:info.totals};
    }

    // Primera etapa: modifica solamente las líneas, SIN marcar custbody_fut_cerrada.
    function applyNative(rec,assessment) {
        if(!assessment.nativeLineClose) C.fail('No corresponde cierre nativo.');
        let modified=0;
        for(const row of assessment.rows) {
            if(row.closed) continue;
            rec.setSublistValue({sublistId:'item',fieldId:'isclosed',line:row.i,value:true});
            modified++;
        }
        if(!modified) C.fail('No existen líneas abiertas para solicitar cierre nativo.');
        return modified;
    }

    function etapaAutorizada(rec,cfg) {
        const h=M.readHistory(rec);
        const status=String(val(rec,'orderstatus')||'');
        if(h.state==='closed' || isClosed(rec)) return null;
        if(h.state==='active' && status==='A') {
            const next=M.nextStage(rec,cfg,h);
            if(!next || next.blocked || !next.rule || !Array.isArray(next.users)) return null;
            return {condicion:String(next.rule.code),nivel:Number(next.level),
                usuarios:next.users.map(String)};
        }
        if(h.state==='rejected' && status==='A') {
            const rejections=(h.rejections||[]).filter(x=>Number(x.cycle)===Number(h.cycle))
                .sort((a,b)=>String(b.at||'').localeCompare(String(a.at||'')));
            const last=rejections[0];
            if(!last || !last.condition || ![1,2].includes(Number(last.level))) return null;
        }
        if((h.state==='rejected' && status==='A') ||
            (h.state==='approved' && status==='B') ||
            (h.state==='approved' && status!=='A')) {
            const last=N.ultimaMatriz(rec,cfg,h);
            if(!last || !Array.isArray(last.destinatarios)) return null;
            return {condicion:String(last.condicion),nivel:Number(last.nivel),
                usuarios:last.destinatarios.map(String)};
        }
        return null;
    }

    function usuarioPuedeCerrar(rec,cfg,usuarioId,assessment) {
        const mode=assessment && assessment.mode || validate(rec,cfg).mode;
        if([MODES.REMAINING,MODES.RETURNED,MODES.FULL,MODES.ORIGINAL_NATIVE,
                MODES.RECONCILE].includes(mode) && isAdmin()) return true;
        const etapa=etapaAutorizada(rec,cfg);
        return !!(etapa && etapa.usuarios.includes(String(usuarioId)));
    }
    function exigirAprobador(rec,cfg,usuarioId,assessment) {
        if(!usuarioPuedeCerrar(rec,cfg,usuarioId,assessment)) {
            C.fail('No tiene permiso para realizar el cierre FUT. Para cierres posteriores '+
                'al surtido se requiere un aprobador de la ultima matriz vigente o un Administrador.');
        }
    }
    // Se conserva únicamente para el cierre administrativo previo a aprobación.
    function apply(rec,assessment) {
        if(assessment.mode!==MODES.BEFORE_APPROVAL)
            C.fail('El cierre nativo se realiza en dos etapas verificadas.');
        rec.setValue({fieldId:LOCK,value:true});
    }

    return {LOCK,MODES,isClosed,assess,validate,verifyNativeClosed,
        applyNative,apply,etapaAutorizada,usuarioPuedeCerrar,exigirAprobador};
});

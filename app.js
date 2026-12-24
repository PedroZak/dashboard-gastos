// app.js — parte "app" do dashboard: guarda no próprio aparelho (IndexedDB) os
// arquivos importados, os gastos lançados à mão e as regras novas do De-Para;
// roda o ETL (etl.js) e entrega os registros pro dashboard.
//
// Nada sai do aparelho: não há servidor, login nem envio de dados. Os registros
// são recalculados a cada abertura — igual ao Python, que monta o dashboard a
// partir dos CSVs — então ensinar uma regra nova reclassifica tudo na hora.

(function () {
    'use strict';

    const DB_NOME = 'gastos-app';
    const DB_VERSAO = 2;
    const STORE_ARQ = 'arquivos';      // CSVs, regras e config importados (bytes originais)
    const STORE_LANC = 'lancamentos';  // gastos lançados à mão
    const STORE_DADOS = 'dados';       // regras novas do De-Para, ajustes de fechamento
    const TODAS_STORES = [STORE_ARQ, STORE_LANC, STORE_DADOS];

    let ultimoResultado = null;
    const estado = {
        config: null,
        regrasImportadas: {},
        regrasLocais: {},
        regras: {},
        ajustesFechamento: {},
        lancamentos: [],
        mesAberto: null,
        ultimaFaturaImportada: null,
        faturaAberta: null,
        manual: null
    };

    // ---------- IndexedDB ----------
    function abrirDB() {
        return new Promise(function (resolve, reject) {
            const req = indexedDB.open(DB_NOME, DB_VERSAO);
            req.onupgradeneeded = function () {
                const db = req.result;
                if (!db.objectStoreNames.contains(STORE_ARQ)) db.createObjectStore(STORE_ARQ, { keyPath: 'chave' });
                if (!db.objectStoreNames.contains(STORE_LANC)) db.createObjectStore(STORE_LANC, { keyPath: 'id' });
                if (!db.objectStoreNames.contains(STORE_DADOS)) db.createObjectStore(STORE_DADOS, { keyPath: 'chave' });
            };
            req.onsuccess = function () { resolve(req.result); };
            req.onerror = function () { reject(req.error); };
        });
    }

    function transacao(stores, modo, acao) {
        return abrirDB().then(function (db) {
            return new Promise(function (resolve, reject) {
                const tx = db.transaction(stores, modo);
                let resultado;
                const req = acao(tx);
                if (req) req.onsuccess = function () { resultado = req.result; };
                tx.oncomplete = function () { db.close(); resolve(resultado); };
                tx.onerror = function () { db.close(); reject(tx.error); };
                tx.onabort = function () { db.close(); reject(tx.error); };
            });
        });
    }

    const dbTodos = function (store) { return transacao([store], 'readonly', function (tx) { return tx.objectStore(store).getAll(); }); };
    const dbSalvarVarios = function (store, itens) { return transacao([store], 'readwrite', function (tx) { itens.forEach(function (i) { tx.objectStore(store).put(i); }); }); };
    const dbApagar = function (store, chave) { return transacao([store], 'readwrite', function (tx) { return tx.objectStore(store).delete(chave); }); };
    const dbLimparTudo = function () { return transacao(TODAS_STORES, 'readwrite', function (tx) { TODAS_STORES.forEach(function (s) { tx.objectStore(s).clear(); }); }); };
    const dbSetDado = function (chave, valor) { return dbSalvarVarios(STORE_DADOS, [{ chave: chave, valor: valor }]); };

    // ---------- Utilidades ----------
    function pad2(n) { return (n < 10 ? '0' : '') + n; }
    function hojeIso() { const d = new Date(); return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }
    function isoParaBr(iso) { const p = iso.split('-'); return p[2] + '/' + p[1] + '/' + p[0]; }
    function chaveParaMesAno(chave) { const p = chave.split('-'); return p[1] + '/' + p[0]; }
    function somarMeses(chave, n) {
        const p = chave.split('-').map(Number);
        const t = p[0] * 12 + (p[1] - 1) + n;
        return Math.floor(t / 12) + '-' + pad2(t % 12 + 1);
    }
    function difMeses(de, ate) {
        const a = de.split('-').map(Number), b = ate.split('-').map(Number);
        return (b[0] * 12 + b[1]) - (a[0] * 12 + a[1]);
    }
    function normalizar(s) { return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim().toUpperCase(); }
    function textoUtf8(bytes) { return new TextDecoder('utf-8').decode(bytes); }
    function elemento(tag, classe, texto) {
        const el = document.createElement(tag);
        if (classe) el.className = classe;
        if (texto !== undefined) el.textContent = texto;
        return el;
    }
    function formatarDataHora(iso) {
        if (!iso) return '—';
        const d = new Date(iso);
        return d.toLocaleDateString('pt-BR') + ' ' + d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    }
    function moeda(v) { return 'R$ ' + v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }

    // Aceita "45,90", "1.234,56", "45.9", "R$ 12".
    function lerValor(texto) {
        let s = String(texto || '').replace(/R\$/i, '').replace(/\s/g, '');
        if (s.indexOf(',') !== -1) s = s.replace(/\./g, '').replace(',', '.');
        if (!/^\d+(\.\d+)?$/.test(s)) return NaN;
        return Math.round(Number(s) * 100) / 100;
    }

    // Divide em parcelas em centavos; a sobra vai na 1ª parcela (como os bancos fazem).
    function valoresParcelas(total, n) {
        const t = Math.round(total * 100);
        const base = Math.floor(t / n);
        return { primeira: (t - base * (n - 1)) / 100, base: base / 100 };
    }

    // ---------- Fechamento das faturas ----------
    // Fatura "AAAA-MM" = fatura que vence nesse mês. Ela cobre as compras feitas
    // depois do fechamento da fatura anterior até o seu próprio fechamento.
    // Ordem de prioridade: ajuste feito no app > tabela do banco_config.json >
    // estimativa (dia "fechamento_dia_padrao" do mês anterior, 28 se não houver).
    function fechamentoDe(chave) {
        if (estado.ajustesFechamento[chave]) return estado.ajustesFechamento[chave];
        const tabela = (estado.config && estado.config.fechamentos_fatura) || {};
        if (tabela[chave]) return tabela[chave];
        const anterior = somarMeses(chave, -1);
        const p = anterior.split('-').map(Number);
        const diaPadrao = parseInt(estado.config && estado.config.fechamento_dia_padrao, 10) || 28;
        const dia = Math.min(diaPadrao, new Date(Date.UTC(p[0], p[1], 0)).getUTCDate());
        return anterior + '-' + pad2(dia);
    }

    function fechamentoEhEstimado(chave) {
        const tabela = (estado.config && estado.config.fechamentos_fatura) || {};
        return !estado.ajustesFechamento[chave] && !tabela[chave];
    }

    function faturaDaData(iso) {
        let m = somarMeses(iso.slice(0, 7), 1);
        let guarda = 0;
        while (iso > fechamentoDe(m) && guarda++ < 36) m = somarMeses(m, 1);
        while (iso <= fechamentoDe(somarMeses(m, -1)) && guarda++ < 72) m = somarMeses(m, -1);
        return m;
    }

    // ---------- De-Para ----------
    // Para lançamentos manuais: aceita tanto o nome amigável ("Madero") quanto o
    // texto como vem na fatura ("GRUPO MADERO SP").
    function classificar(descricao) {
        const alvo = normalizar(descricao);
        const chaves = Object.keys(estado.regras);
        for (let i = 0; i < chaves.length; i++) {
            const r = estado.regras[chaves[i]];
            if (r && normalizar(r.nome) === alvo) return { nome: r.nome, categoria: r.categoria, conhecido: true };
        }
        const prefixos = estado.config ? estado.config.prefixos_adquirente : undefined;
        const res = ETL.aplicarDePara(descricao, estado.regras, prefixos);
        if (res[1] === 'Precisa Validar') return { nome: String(descricao).trim(), categoria: 'Precisa Validar', conhecido: false };
        return { nome: res[0], categoria: res[1], conhecido: true };
    }

    function chaveDeRegra(descricao) { return ETL.limparNomeEstabelecimento(descricao); }

    function categoriasConhecidas() {
        const set = new Set();
        Object.keys(estado.regras).forEach(function (k) { if (estado.regras[k] && estado.regras[k].categoria) set.add(estado.regras[k].categoria); });
        set.delete('Precisa Validar');
        return Array.from(set).sort(function (a, b) { return a.localeCompare(b); });
    }

    // ---------- Lançamentos manuais -> linhas do dashboard ----------
    // Cada lançamento vira linha(s) no mesmo formato do CSV do banco. Uma compra
    // parcelada gera a parcela de cada fatura até a fatura aberta (1/6, 2/6...),
    // como o banco faria. Quando a fatura daquele mês é importada, o lançamento
    // passa a ser "coberto": o dado do banco vale e o manual sai das contas
    // (evita contar o mesmo gasto 2x até a conciliação automática existir).
    function montarLinhasManuais() {
        const M = estado.mesAberto;
        const ult = estado.ultimaFaturaImportada;
        const linhas = [];
        const pendentes = [];
        const cobertos = [];
        let compromissos = 0;

        estado.lancamentos.forEach(function (l) {
            const F0 = faturaDaData(l.data);
            if (ult && F0 <= ult) { cobertos.push(l); return; }
            const n = l.parcelas || 1;
            const v = valoresParcelas(l.valor, n);
            const cls = classificar(l.descricao);
            const p = l.data.split('-');
            let kUltima = 0;
            for (let k = 1; k <= n; k++) {
                const Fk = somarMeses(F0, k - 1);
                if (k > 1 && Fk > M) break;
                kUltima = k;
                linhas.push({
                    Data: l.data,
                    DataExibicao: p[2] + '/' + p[1] + '/' + p[0],
                    MesAno: p[1] + '/' + p[0],
                    Cartao: l.cartao,
                    EstabelecimentoBruto: l.descricao.trim().toUpperCase(),
                    Estabelecimento: cls.nome,
                    Categoria: cls.categoria,
                    Parcela: n > 1 ? k + '/' + n : 'Única',
                    Valor: k === 1 ? v.primeira : v.base,
                    ValorUS: 0,
                    Cotacao: 0,
                    Internacional: 0,
                    Ocorrencia: 0,
                    FaturaMes: Fk,
                    Manual: true,
                    LancamentoId: l.id
                });
            }
            if (n > kUltima) compromissos += (n - kUltima) * v.base;
            pendentes.push({ lanc: l, fatura: F0, classificacao: cls });
        });
        return { linhas: linhas, pendentes: pendentes, cobertos: cobertos, compromissos: compromissos };
    }

    // ---------- Fatura aberta ----------
    function calcularFaturaAberta(registrosCsv, linhasManuais) {
        const M = estado.mesAberto;
        // Estado mais recente de cada compra parcelada vinda das faturas (mesma
        // chave da aba Parcelamentos) + em que fatura esse estado foi cobrado.
        const grupos = {};
        registrosCsv.forEach(function (r) {
            const m = String(r.Parcela).match(/^(\d+)\/(\d+)$/);
            if (!m || !r.FaturaMes) return;
            const atual = +m[1], total = +m[2];
            if (total <= 1) return;
            const ch = r.EstabelecimentoBruto + '|' + total;
            if (!grupos[ch] || atual > grupos[ch].atual) grupos[ch] = { atual: atual, total: total, valor: r.Valor, F: r.FaturaMes, nome: r.Estabelecimento };
        });
        let parcelas = 0, lancados = 0, qtdLancados = 0;
        const itensParcelas = [];
        Object.keys(grupos).forEach(function (ch) {
            const g = grupos[ch];
            const dif = difMeses(g.F, M);
            const k = g.atual + dif;
            if (dif > 0 && k <= g.total) {
                parcelas += g.valor;
                itensParcelas.push({ nome: g.nome, parcela: k + '/' + g.total, valor: g.valor, manual: false });
            }
        });
        linhasManuais.forEach(function (r) {
            if (r.FaturaMes !== M) return;
            const k = r.Parcela === 'Única' ? 1 : parseInt(r.Parcela, 10);
            if (k === 1) { lancados += r.Valor; qtdLancados++; }
            else {
                parcelas += r.Valor;
                itensParcelas.push({ nome: r.Estabelecimento, parcela: r.Parcela, valor: r.Valor, manual: true });
            }
        });
        itensParcelas.sort(function (a, b) { return b.valor - a.valor; });
        return { mes: M, fechamento: fechamentoDe(M), parcelas: parcelas, lancados: lancados, qtdLancados: qtdLancados, total: parcelas + lancados, itensParcelas: itensParcelas };
    }

    function renderizarFaturaAberta() {
        const fa = estado.faturaAberta;
        const sec = document.getElementById('faturaAberta');
        if (!fa) { sec.hidden = true; return; }
        sec.hidden = false;
        const hoje = hojeIso();
        const diasAteFechar = Math.round((Date.parse(fa.fechamento) - Date.parse(hoje)) / 86400000);
        document.getElementById('faTitulo').textContent = 'Fatura aberta · ' + chaveParaMesAno(fa.mes);
        document.getElementById('faTotal').textContent = formatMoney(fa.total);
        let txtFech = 'Fecha em ' + isoParaBr(fa.fechamento);
        if (diasAteFechar === 0) txtFech += ' (hoje)';
        else if (diasAteFechar === 1) txtFech += ' (amanhã)';
        else if (diasAteFechar > 1) txtFech += ' (em ' + diasAteFechar + ' dias)';
        if (fechamentoEhEstimado(fa.mes)) txtFech += ' · data estimada, ajuste nos detalhes';
        document.getElementById('faFechamento').textContent = txtFech;
        document.getElementById('faParcelas').textContent = formatMoney(fa.parcelas);
        document.getElementById('faLancados').textContent = formatMoney(fa.lancados) + ' (' + fa.qtdLancados + ')';
        document.getElementById('faFechamentoInput').value = fa.fechamento;

        const lista = document.getElementById('faLista');
        lista.innerHTML = '';
        const man = estado.manual;

        if (fa.itensParcelas.length) {
            lista.appendChild(elemento('div', 'fa-subtitulo', 'Parcelas que caem nesta fatura'));
            fa.itensParcelas.forEach(function (it) {
                const linha = elemento('div', 'fa-item');
                linha.appendChild(elemento('span', 'fa-item-nome', it.nome + ' · ' + it.parcela + (it.manual ? ' · lançado' : '')));
                linha.appendChild(elemento('span', 'fa-item-valor', formatMoney(it.valor)));
                lista.appendChild(linha);
            });
        }

        lista.appendChild(elemento('div', 'fa-subtitulo', 'Seus lançamentos (ainda sem fatura importada)'));
        if (!man.pendentes.length) lista.appendChild(elemento('div', 'fa-vazio', 'Nenhum lançamento ainda. Toque em "+ Lançar gasto".'));
        man.pendentes.slice().sort(function (a, b) { return b.lanc.data.localeCompare(a.lanc.data) || b.lanc.criadoEm.localeCompare(a.lanc.criadoEm); })
            .forEach(function (p) {
                const l = p.lanc;
                const linha = elemento('div', 'fa-item');
                const info = elemento('div', 'fa-item-info');
                info.appendChild(elemento('span', 'fa-item-nome', p.classificacao.nome + (p.classificacao.conhecido ? '' : ' ❓')));
                info.appendChild(elemento('span', 'fa-item-detalhe',
                    isoParaBr(l.data) + ' · cartão ' + l.cartao + ' · ' + p.classificacao.categoria +
                    (l.parcelas > 1 ? ' · ' + l.parcelas + 'x' : '') + ' · fatura ' + chaveParaMesAno(p.fatura)));
                linha.appendChild(info);
                linha.appendChild(elemento('span', 'fa-item-valor', formatMoney(l.valor)));
                const btn = elemento('button', 'painel-remover', '✕');
                btn.type = 'button';
                btn.setAttribute('aria-label', 'Apagar lançamento ' + p.classificacao.nome);
                btn.onclick = function () {
                    if (!confirm('Apagar o lançamento "' + p.classificacao.nome + '" de ' + isoParaBr(l.data) + '?')) return;
                    dbApagar(STORE_LANC, l.id).then(atualizarTudo);
                };
                linha.appendChild(btn);
                lista.appendChild(linha);
            });

        if (man.cobertos.length) {
            const aviso = elemento('div', 'fa-cobertos');
            aviso.appendChild(elemento('span', '', man.cobertos.length + ' lançamento(s) já estão em faturas importadas e não entram mais nas contas.'));
            const btn = elemento('button', 'painel-btn', 'Remover esses lançamentos');
            btn.type = 'button';
            btn.onclick = function () {
                if (!confirm('Remover os ' + man.cobertos.length + ' lançamentos que já estão nas faturas importadas?')) return;
                transacao([STORE_LANC], 'readwrite', function (tx) { man.cobertos.forEach(function (l) { tx.objectStore(STORE_LANC).delete(l.id); }); }).then(atualizarTudo);
            };
            aviso.appendChild(btn);
            lista.appendChild(aviso);
        }
    }

    // A fatura ajustada é deduzida da própria data: um fechamento em novembro é
    // sempre da fatura que vence em dezembro (o fechamento cai no fim do mês
    // anterior ao vencimento). Usar "a fatura aberta" não serve: depois de
    // antecipar o fechamento, a fatura aberta já passa a ser a seguinte.
    async function ajustarFechamento(valor) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(valor || '')) return;
        estado.ajustesFechamento[somarMeses(valor.slice(0, 7), 1)] = valor;
        await dbSetDado('ajustesFechamento', estado.ajustesFechamento);
        await atualizarTudo();
    }

    // ---------- Importação de arquivos ----------
    function lerArquivo(arquivo) {
        return new Promise(function (resolve, reject) {
            const r = new FileReader();
            r.onload = function () { resolve(r.result); };
            r.onerror = function () { reject(r.error); };
            r.readAsArrayBuffer(arquivo);
        });
    }

    function classificarJson(obj) {
        if (obj && obj.formato === 'backup-gastos') return 'backup';
        if (obj && typeof obj === 'object' && obj.colunas && typeof obj.colunas === 'object') return 'config';
        const valores = obj && typeof obj === 'object' ? Object.values(obj) : [];
        if (valores.length && valores.every(function (v) { return v && typeof v === 'object' && 'nome' in v && 'categoria' in v; })) return 'regras';
        return null;
    }

    function bytesParaBase64(bytes) {
        const u8 = new Uint8Array(bytes);
        let bin = '';
        for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
        return btoa(bin);
    }

    function base64ParaBytes(b64) {
        const bin = atob(b64);
        const u8 = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
        return u8.buffer;
    }

    async function restaurarBackup(backup) {
        await dbLimparTudo();
        await dbSalvarVarios(STORE_ARQ, (backup.arquivos || []).map(function (a) {
            return { chave: a.chave, tipo: a.tipo, nome: a.nome, importadoEm: a.importadoEm, bytes: base64ParaBytes(a.base64) };
        }));
        if (backup.lancamentos) await dbSalvarVarios(STORE_LANC, backup.lancamentos);
        if (backup.dados) await dbSalvarVarios(STORE_DADOS, backup.dados);
    }

    async function importarArquivos(lista) {
        const itens = [];
        const mensagens = [];
        let backup = null;
        for (const arquivo of Array.from(lista)) {
            const bytes = await lerArquivo(arquivo);
            const nome = arquivo.name;
            const agora = new Date().toISOString();
            if (/\.json$/i.test(nome)) {
                let obj;
                try { obj = JSON.parse(textoUtf8(bytes)); }
                catch (e) { mensagens.push('⚠️ ' + nome + ': JSON inválido — ignorado.'); continue; }
                const tipo = classificarJson(obj);
                if (tipo === 'backup') { backup = obj; continue; }
                if (!tipo) { mensagens.push('⚠️ ' + nome + ': não reconheci como regras do De-Para nem configuração do banco — ignorado.'); continue; }
                itens.push({ chave: tipo, tipo: tipo, nome: nome, bytes: bytes, importadoEm: agora });
                mensagens.push('✅ ' + (tipo === 'regras' ? 'Regras do De-Para' : 'Configuração do banco') + ': ' + nome);
            } else {
                itens.push({ chave: 'fatura:' + nome, tipo: 'fatura', nome: nome, bytes: bytes, importadoEm: agora });
                mensagens.push('✅ Fatura: ' + nome);
            }
        }
        if (backup) {
            if (confirm('Restaurar o backup vai SUBSTITUIR todos os dados guardados neste aparelho (faturas, lançamentos e regras). Continuar?')) {
                await restaurarBackup(backup);
                mensagens.push('✅ Backup restaurado (' + (backup.arquivos || []).length + ' arquivos, ' + (backup.lancamentos || []).length + ' lançamentos).');
            }
        }
        if (itens.length) await dbSalvarVarios(STORE_ARQ, itens);
        return mensagens;
    }

    // ---------- Processamento ----------
    async function carregarEProcessar() {
        const itens = await dbTodos(STORE_ARQ);
        const lancamentos = await dbTodos(STORE_LANC);
        const dados = await dbTodos(STORE_DADOS);
        const dado = function (chave) { const d = dados.find(function (x) { return x.chave === chave; }); return d ? d.valor : null; };

        const faturas = itens.filter(function (i) { return i.tipo === 'fatura'; })
            .sort(function (a, b) { return a.nome.localeCompare(b.nome); });
        const itemRegras = itens.find(function (i) { return i.tipo === 'regras'; });
        const itemConfig = itens.find(function (i) { return i.tipo === 'config'; });

        let configBruta = null, regrasImportadas = {};
        const avisos = [];
        if (itemConfig) {
            try { configBruta = JSON.parse(textoUtf8(itemConfig.bytes)); } catch (e) { avisos.push('Configuração do banco ilegível — usando o padrão.'); }
        }
        if (itemRegras) {
            try { regrasImportadas = JSON.parse(textoUtf8(itemRegras.bytes)); } catch (e) { avisos.push('Regras do De-Para ilegíveis — tudo cairá em "Precisa Validar".'); }
        }
        estado.config = ETL.mesclarConfig(configBruta);
        estado.regrasImportadas = regrasImportadas;
        estado.regrasLocais = dado('regrasLocais') || {};
        estado.ajustesFechamento = dado('ajustesFechamento') || {};
        // Regras ensinadas no app valem por cima das importadas (e entram no fim da
        // ordem, o que preserva a prioridade das regras antigas no match por trecho).
        estado.regras = Object.assign({}, regrasImportadas, estado.regrasLocais);
        estado.lancamentos = lancamentos;

        const arquivos = faturas.map(function (f) { return { nome: f.nome, texto: ETL.decodificar(f.bytes, estado.config.encoding) }; });
        const resultado = ETL.processar(arquivos, configBruta, estado.regras);
        resultado.avisos = avisos.concat(resultado.avisos);
        resultado.itens = itens;
        resultado.itemRegras = itemRegras || null;
        resultado.itemConfig = itemConfig || null;
        resultado.faturas = faturas;
        resultado.qtdRegras = Object.keys(estado.regras).length;
        resultado.qtdRegrasNovas = Object.keys(estado.regrasLocais).filter(function (k) {
            const imp = regrasImportadas[k], loc = estado.regrasLocais[k];
            return !imp || imp.nome !== loc.nome || imp.categoria !== loc.categoria;
        }).length;

        const meses = resultado.registros.map(function (r) { return r.FaturaMes; }).filter(Boolean).sort();
        estado.ultimaFaturaImportada = meses.length ? meses[meses.length - 1] : null;
        estado.mesAberto = faturaDaData(hojeIso());
        return resultado;
    }

    function limparSelects() {
        ['filtroMes', 'filtroCartao', 'filtroCategoria'].forEach(function (id) {
            const s = document.getElementById(id);
            s.length = 1;
            s.value = 'Todos';
        });
        document.getElementById('filtroBusca').value = '';
        filtroCategoriaConjunto = null;
        filtroDiaExato = null;
    }

    function preencherListas() {
        const nomes = new Set();
        Object.keys(estado.regras).forEach(function (k) { if (estado.regras[k] && estado.regras[k].nome) nomes.add(estado.regras[k].nome); });
        estado.lancamentos.forEach(function (l) { nomes.add(l.descricao); });
        const preencher = function (id, valores) {
            const dl = document.getElementById(id);
            dl.innerHTML = '';
            valores.forEach(function (v) { const o = document.createElement('option'); o.value = v; dl.appendChild(o); });
        };
        preencher('listaNomes', Array.from(nomes).sort(function (a, b) { return a.localeCompare(b); }));
        preencher('listaCategorias', categoriasConhecidas());
        const cartoes = new Set(dadosOriginais.map(function (d) { return String(d.Cartao); }));
        preencher('listaCartoes', Array.from(cartoes).sort());
    }

    async function atualizarTudo() {
        try {
            ultimoResultado = await carregarEProcessar();
        } catch (e) {
            ultimoResultado = null;
            renderizarPainel(['❌ Erro ao ler os dados guardados: ' + e.message]);
            return;
        }
        estado.manual = montarLinhasManuais();
        dadosOriginais = ultimoResultado.registros.concat(estado.manual.linhas);
        compromissosFuturos = Math.round((ultimoResultado.compromissos + estado.manual.compromissos) * 100) / 100;
        estado.faturaAberta = calcularFaturaAberta(ultimoResultado.registros, estado.manual.linhas);

        const temDados = dadosOriginais.length > 0 || estado.lancamentos.length > 0;
        document.body.classList.toggle('sem-dados', !temDados);

        limparSelects();
        iniciarDashboard();
        renderizarFaturaAberta();
        preencherListas();
        if (temDados) {
            if (document.getElementById('abaParcelamentos').style.display !== 'none') renderizarParcelamentos();
            if (document.getElementById('abaAssinaturas').style.display !== 'none') renderizarAssinaturas();
        } else {
            abrirPainel();
        }
        renderizarPainel();
    }

    // ---------- Painel "Meus dados" ----------
    function renderizarPainel(mensagens) {
        const r = ultimoResultado;
        const resumo = document.getElementById('painelResumo');
        const lista = document.getElementById('painelLista');
        const msgs = document.getElementById('painelMensagens');
        resumo.innerHTML = '';
        lista.innerHTML = '';
        if (mensagens !== undefined) {
            msgs.innerHTML = '';
            mensagens.forEach(function (m) { msgs.appendChild(elemento('div', 'painel-msg', m)); });
        }
        if (!r) return;

        const linhas = [
            ['Faturas', String(r.faturas.length) + (estado.ultimaFaturaImportada ? ' (última: ' + chaveParaMesAno(estado.ultimaFaturaImportada) + ')' : '')],
            ['Transações das faturas', String(r.registros.length)],
            ['Soma conferida', formatMoney(r.somaBruta)],
            ['Lançamentos manuais', String(estado.lancamentos.length)],
            ['Regras do De-Para', r.itemRegras ? r.itemRegras.nome + ' (' + r.qtdRegras + ')' : (r.qtdRegras ? r.qtdRegras + ' regras ensinadas no app' : 'nenhuma — tudo cai em "Precisa Validar"')],
            ['Regras novas (ainda não exportadas)', String(r.qtdRegrasNovas)],
            ['Banco', r.itemConfig ? r.config.nome_banco : 'formato padrão']
        ];
        const ultima = r.itens.reduce(function (m, i) { return i.importadoEm > m ? i.importadoEm : m; }, '');
        linhas.push(['Última importação', formatarDataHora(ultima)]);
        linhas.forEach(function (l) {
            const linha = elemento('div', 'painel-resumo-linha');
            linha.appendChild(elemento('span', 'painel-rotulo', l[0]));
            linha.appendChild(elemento('span', 'painel-valor', l[1]));
            resumo.appendChild(linha);
        });

        r.avisos.forEach(function (a) { resumo.appendChild(elemento('div', 'painel-msg painel-aviso', '⚠️ ' + a)); });

        const arquivos = r.faturas.slice().reverse()
            .concat(r.itemRegras ? [r.itemRegras] : [])
            .concat(r.itemConfig ? [r.itemConfig] : []);
        arquivos.forEach(function (item) {
            const li = elemento('li', 'painel-arquivo');
            const info = elemento('div', 'painel-arquivo-info');
            info.appendChild(elemento('span', 'painel-arquivo-nome', item.nome));
            const detalhe = item.tipo === 'fatura'
                ? (r.porArquivo[item.nome] || 0) + ' transações'
                : (item.tipo === 'regras' ? 'regras do De-Para' : 'configuração do banco');
            info.appendChild(elemento('span', 'painel-arquivo-detalhe', detalhe + ' · importado em ' + formatarDataHora(item.importadoEm)));
            li.appendChild(info);
            const btn = elemento('button', 'painel-remover', '✕');
            btn.type = 'button';
            btn.title = 'Remover ' + item.nome;
            btn.setAttribute('aria-label', 'Remover ' + item.nome);
            btn.onclick = function () {
                if (!confirm('Remover "' + item.nome + '" deste aparelho? (O arquivo original no Drive não é afetado.)')) return;
                dbApagar(STORE_ARQ, item.chave).then(atualizarTudo);
            };
            li.appendChild(btn);
            lista.appendChild(li);
        });
    }

    function abrirPainel() { document.getElementById('painelDados').hidden = false; }

    function fecharPainel() {
        if (document.body.classList.contains('sem-dados')) return;
        document.getElementById('painelDados').hidden = true;
    }

    function alternarPainel() {
        const p = document.getElementById('painelDados');
        if (p.hidden) { abrirPainel(); p.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
        else fecharPainel();
    }

    async function aoEscolherArquivos(input) {
        if (!input.files || !input.files.length) return;
        const msgs = await importarArquivos(input.files);
        input.value = '';
        await atualizarTudo();
        renderizarPainel(msgs);
    }

    // Salva/compartilha um arquivo. No celular, o menu "Compartilhar" permite
    // salvar direto no Google Drive.
    async function entregarArquivo(nome, conteudo, tipo) {
        const blob = new Blob([conteudo], { type: tipo });
        const arquivo = typeof File === 'function' ? new File([blob], nome, { type: tipo }) : null;
        if (arquivo && navigator.canShare && navigator.canShare({ files: [arquivo] })) {
            try { await navigator.share({ files: [arquivo], title: nome }); return; }
            catch (e) { if (e && e.name === 'AbortError') return; }
        }
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = nome;
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    }

    async function exportarBackup() {
        const itens = await dbTodos(STORE_ARQ);
        const lancamentos = await dbTodos(STORE_LANC);
        const dados = await dbTodos(STORE_DADOS);
        if (!itens.length && !lancamentos.length && !dados.length) { alert('Não há nada guardado para exportar.'); return; }
        const backup = {
            formato: 'backup-gastos',
            versao: 2,
            criadoEm: new Date().toISOString(),
            arquivos: itens.map(function (i) {
                return { chave: i.chave, tipo: i.tipo, nome: i.nome, importadoEm: i.importadoEm, base64: bytesParaBase64(i.bytes) };
            }),
            lancamentos: lancamentos,
            dados: dados
        };
        await entregarArquivo('backup-gastos-' + hojeIso() + '.json', JSON.stringify(backup), 'application/json');
    }

    async function exportarDePara() {
        if (!Object.keys(estado.regras).length) { alert('Não há regras do De-Para para exportar.'); return; }
        const nome = (ultimoResultado && ultimoResultado.itemRegras) ? ultimoResultado.itemRegras.nome : 'de_para_regras_final.json';
        alert('Salve o arquivo na pasta Code do Drive SUBSTITUINDO o "' + nome + '" (mesmo nome). Depois, importe-o de novo aqui para zerar a contagem de regras novas.');
        await entregarArquivo(nome, JSON.stringify(estado.regras, null, 4), 'application/json');
    }

    async function apagarTudo() {
        if (!confirm('Apagar TODOS os dados deste aparelho (faturas importadas, lançamentos manuais e regras ensinadas)? Os arquivos no Drive não são afetados, mas lançamentos e regras não exportados se perdem.')) return;
        await dbLimparTudo();
        await atualizarTudo();
        renderizarPainel(['🗑️ Dados deste aparelho apagados.']);
    }

    // ---------- Diálogo: lançar gasto ----------
    function abrirDialogo(id) {
        const d = document.getElementById(id);
        if (typeof d.showModal === 'function') d.showModal(); else d.setAttribute('open', '');
    }
    function fecharDialogo(id) {
        const d = document.getElementById(id);
        if (typeof d.close === 'function') d.close(); else d.removeAttribute('open');
    }

    function abrirLancamento() {
        const form = document.getElementById('formLancamento');
        form.reset();
        document.getElementById('lcData').value = hojeIso();
        let ultimoCartao = '';
        try { ultimoCartao = localStorage.getItem('ultimoCartao') || ''; } catch (e) {}
        if (!ultimoCartao) {
            const opcoes = document.getElementById('listaCartoes').options;
            if (opcoes.length) ultimoCartao = opcoes[0].value;
        }
        document.getElementById('lcCartao').value = ultimoCartao;
        const sel = document.getElementById('lcParcelas');
        if (!sel.options.length) {
            for (let n = 1; n <= 24; n++) sel.add(new Option(n === 1 ? 'À vista (1x)' : n + 'x', String(n)));
        }
        sel.value = '1';
        previewClassificacao();
        previewParcelas();
        abrirDialogo('dlgLancamento');
        setTimeout(function () { document.getElementById('lcValor').focus(); }, 50);
    }

    function previewClassificacao() {
        const desc = document.getElementById('lcDescricao').value;
        const prev = document.getElementById('lcPreview');
        const ensinar = document.getElementById('lcEnsinar');
        if (!desc.trim()) { prev.textContent = ''; ensinar.hidden = true; return; }
        const c = classificar(desc);
        if (c.conhecido) {
            prev.textContent = '✓ ' + c.nome + ' · ' + c.categoria;
            prev.className = 'lc-preview lc-ok';
            ensinar.hidden = true;
        } else {
            prev.textContent = '❓ Não está no De-Para';
            prev.className = 'lc-preview lc-novo';
            ensinar.hidden = false;
            const nome = document.getElementById('lcNome');
            if (!nome.dataset.editado) nome.value = desc.trim();
        }
    }

    function previewParcelas() {
        const n = parseInt(document.getElementById('lcParcelas').value, 10) || 1;
        const valor = lerValor(document.getElementById('lcValor').value);
        const out = document.getElementById('lcParcPreview');
        if (n <= 1 || !(valor > 0)) { out.textContent = ''; return; }
        const v = valoresParcelas(valor, n);
        out.textContent = v.primeira === v.base
            ? n + 'x de ' + moeda(v.base)
            : '1ª de ' + moeda(v.primeira) + ' + ' + (n - 1) + 'x de ' + moeda(v.base);
    }

    async function salvarLancamento(ev) {
        ev.preventDefault();
        const valor = lerValor(document.getElementById('lcValor').value);
        const descricao = document.getElementById('lcDescricao').value.replace(/[<>]/g, '').trim();
        const data = document.getElementById('lcData').value;
        const cartao = document.getElementById('lcCartao').value.trim();
        const parcelas = parseInt(document.getElementById('lcParcelas').value, 10) || 1;
        if (!(valor > 0)) { alert('Valor inválido. Use, por exemplo, 45,90.'); return false; }
        if (!descricao || !data || !cartao) { alert('Preencha descrição, data e cartão.'); return false; }

        const ensinar = !document.getElementById('lcEnsinar').hidden;
        const nomeNovo = document.getElementById('lcNome').value.replace(/[<>]/g, '').trim();
        const catNova = document.getElementById('lcCategoria').value.replace(/[<>]/g, '').trim();
        if (ensinar && nomeNovo && catNova) {
            estado.regrasLocais[chaveDeRegra(descricao)] = { nome: nomeNovo, categoria: catNova };
            await dbSetDado('regrasLocais', estado.regrasLocais);
        }

        const agora = new Date().toISOString();
        await dbSalvarVarios(STORE_LANC, [{
            id: 'l' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
            data: data, descricao: descricao, valor: valor, parcelas: parcelas, cartao: cartao, criadoEm: agora
        }]);
        try { localStorage.setItem('ultimoCartao', cartao); } catch (e) {}
        fecharDialogo('dlgLancamento');
        await atualizarTudo();
        return false;
    }

    // ---------- Diálogo: ensinar regra (itens "Precisa Validar") ----------
    function abrirRegra(descricaoBruta) {
        document.getElementById('rgOrigem').textContent = descricaoBruta;
        document.getElementById('rgChave').value = chaveDeRegra(descricaoBruta);
        document.getElementById('rgNome').value = '';
        document.getElementById('rgCategoria').value = '';
        abrirDialogo('dlgRegra');
        setTimeout(function () { document.getElementById('rgNome').focus(); }, 50);
    }

    async function salvarRegra(ev) {
        ev.preventDefault();
        const chave = document.getElementById('rgChave').value.replace(/\s+/g, ' ').trim().toUpperCase();
        const nome = document.getElementById('rgNome').value.replace(/[<>]/g, '').trim();
        const categoria = document.getElementById('rgCategoria').value.replace(/[<>]/g, '').trim();
        if (!chave || !nome || !categoria) { alert('Preencha os três campos.'); return false; }
        if (chave.length < 4 && !confirm('A chave "' + chave + '" é muito curta: qualquer estabelecimento que CONTENHA esse texto vai cair nessa regra. Salvar mesmo assim?')) return false;
        estado.regrasLocais[chave] = { nome: nome, categoria: categoria };
        await dbSetDado('regrasLocais', estado.regrasLocais);
        fecharDialogo('dlgRegra');
        await atualizarTudo();
        return false;
    }

    // Tocar numa linha "Precisa Validar" da tabela abre o diálogo de ensinar regra.
    function aoClicarTabela(ev) {
        const tr = ev.target.closest('tr');
        if (!tr || !tr.classList.contains('linha-validar')) return;
        const idx = Array.prototype.indexOf.call(tr.parentNode.children, tr);
        const registro = dadosAtuais[(paginaAtual - 1) * linhasPorPagina + idx];
        if (registro) abrirRegra(registro.EstabelecimentoBruto);
    }

    // ---------- Integração com o dashboard ----------
    // O botão de olho também precisa mascarar o painel e a fatura aberta.
    const alternarValoresOriginal = window.alternarValores;
    window.alternarValores = function () {
        alternarValoresOriginal();
        renderizarPainel();
        renderizarFaturaAberta();
    };

    window.alternarPainel = alternarPainel;
    window.fecharPainel = fecharPainel;
    window.aoEscolherArquivos = aoEscolherArquivos;
    window.exportarBackup = exportarBackup;
    window.exportarDePara = exportarDePara;
    window.apagarTudo = apagarTudo;
    window.abrirLancamento = abrirLancamento;
    window.salvarLancamento = salvarLancamento;
    window.previewClassificacao = previewClassificacao;
    window.previewParcelas = previewParcelas;
    window.salvarRegra = salvarRegra;
    window.fecharDialogo = fecharDialogo;
    window.ajustarFechamento = ajustarFechamento;
    // Exposto só para depuração/testes.
    window.__gastosApp = { estado: estado, faturaDaData: faturaDaData, fechamentoDe: fechamentoDe, classificar: classificar, valoresParcelas: valoresParcelas, lerValor: lerValor };

    window.addEventListener('load', function () {
        document.getElementById('tabelaCorpo').addEventListener('click', aoClicarTabela);
        document.getElementById('lcNome').addEventListener('input', function () { this.dataset.editado = '1'; });
        document.getElementById('formLancamento').addEventListener('reset', function () { delete document.getElementById('lcNome').dataset.editado; });
        atualizarTudo();
        if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
            navigator.serviceWorker.register('sw.js').catch(function () {});
        }
    });
})();

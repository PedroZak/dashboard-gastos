// app.js — parte "app" do dashboard: guarda os arquivos importados no próprio
// aparelho (IndexedDB), roda o ETL (etl.js) e entrega os registros pro dashboard.
//
// Nada sai do aparelho: não há servidor, login nem envio de dados. O que fica
// guardado são os ARQUIVOS originais (CSVs, regras, config). Os registros são
// recalculados a cada abertura — igual ao Python, que monta o dashboard a partir
// dos CSVs — então trocar as regras do De-Para reclassifica tudo na hora.

(function () {
    'use strict';

    const DB_NOME = 'gastos-app';
    const DB_VERSAO = 1;
    const STORE = 'arquivos';
    let ultimoResultado = null;

    // ---------- IndexedDB ----------
    function abrirDB() {
        return new Promise(function (resolve, reject) {
            const req = indexedDB.open(DB_NOME, DB_VERSAO);
            req.onupgradeneeded = function () {
                const db = req.result;
                if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'chave' });
            };
            req.onsuccess = function () { resolve(req.result); };
            req.onerror = function () { reject(req.error); };
        });
    }

    function transacao(modo, acao) {
        return abrirDB().then(function (db) {
            return new Promise(function (resolve, reject) {
                const tx = db.transaction(STORE, modo);
                const store = tx.objectStore(STORE);
                let resultado;
                const req = acao(store);
                if (req) req.onsuccess = function () { resultado = req.result; };
                tx.oncomplete = function () { db.close(); resolve(resultado); };
                tx.onerror = function () { db.close(); reject(tx.error); };
                tx.onabort = function () { db.close(); reject(tx.error); };
            });
        });
    }

    const dbTodos = function () { return transacao('readonly', function (s) { return s.getAll(); }); };
    const dbSalvarVarios = function (itens) { return transacao('readwrite', function (s) { itens.forEach(function (i) { s.put(i); }); }); };
    const dbApagar = function (chave) { return transacao('readwrite', function (s) { return s.delete(chave); }); };
    const dbLimpar = function () { return transacao('readwrite', function (s) { return s.clear(); }); };

    // ---------- Classificação dos arquivos importados ----------
    function lerArquivo(arquivo) {
        return new Promise(function (resolve, reject) {
            const r = new FileReader();
            r.onload = function () { resolve(r.result); };
            r.onerror = function () { reject(r.error); };
            r.readAsArrayBuffer(arquivo);
        });
    }

    function textoUtf8(bytes) { return new TextDecoder('utf-8').decode(bytes); }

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
            if (confirm('Restaurar o backup vai SUBSTITUIR todos os dados guardados neste aparelho. Continuar?')) {
                await dbLimpar();
                await dbSalvarVarios(backup.arquivos.map(function (a) {
                    return { chave: a.chave, tipo: a.tipo, nome: a.nome, importadoEm: a.importadoEm, bytes: base64ParaBytes(a.base64) };
                }));
                mensagens.push('✅ Backup restaurado (' + backup.arquivos.length + ' arquivos).');
            }
        }
        if (itens.length) await dbSalvarVarios(itens);
        return mensagens;
    }

    // ---------- Processamento ----------
    async function carregarEProcessar() {
        const itens = await dbTodos();
        const faturas = itens.filter(function (i) { return i.tipo === 'fatura'; })
            .sort(function (a, b) { return a.nome.localeCompare(b.nome); });
        const itemRegras = itens.find(function (i) { return i.tipo === 'regras'; });
        const itemConfig = itens.find(function (i) { return i.tipo === 'config'; });

        let configBruta = null, regras = {};
        const avisos = [];
        if (itemConfig) {
            try { configBruta = JSON.parse(textoUtf8(itemConfig.bytes)); } catch (e) { avisos.push('Configuração do banco ilegível — usando o padrão.'); }
        }
        if (itemRegras) {
            try { regras = JSON.parse(textoUtf8(itemRegras.bytes)); } catch (e) { avisos.push('Regras do De-Para ilegíveis — tudo cairá em "Precisa Validar".'); }
        }
        const config = ETL.mesclarConfig(configBruta);
        const arquivos = faturas.map(function (f) { return { nome: f.nome, texto: ETL.decodificar(f.bytes, config.encoding) }; });
        const resultado = ETL.processar(arquivos, configBruta, regras);
        resultado.avisos = avisos.concat(resultado.avisos);
        resultado.itens = itens;
        resultado.itemRegras = itemRegras || null;
        resultado.itemConfig = itemConfig || null;
        resultado.faturas = faturas;
        resultado.qtdRegras = Object.keys(regras).length;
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

    async function atualizarTudo() {
        try {
            ultimoResultado = await carregarEProcessar();
        } catch (e) {
            ultimoResultado = null;
            renderizarPainel(['❌ Erro ao ler os dados guardados: ' + e.message]);
            return;
        }
        dadosOriginais = ultimoResultado.registros;
        compromissosFuturos = ultimoResultado.compromissos;
        const temDados = dadosOriginais.length > 0;
        document.body.classList.toggle('sem-dados', !temDados);

        limparSelects();
        iniciarDashboard();
        if (temDados) {
            if (document.getElementById('abaParcelamentos').style.display !== 'none') renderizarParcelamentos();
            if (document.getElementById('abaAssinaturas').style.display !== 'none') renderizarAssinaturas();
        } else {
            abrirPainel();
        }
        renderizarPainel();
    }

    // ---------- Painel "Meus dados" ----------
    function formatarDataHora(iso) {
        if (!iso) return '—';
        const d = new Date(iso);
        return d.toLocaleDateString('pt-BR') + ' ' + d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    }

    function elemento(tag, classe, texto) {
        const el = document.createElement(tag);
        if (classe) el.className = classe;
        if (texto !== undefined) el.textContent = texto;
        return el;
    }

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
            ['Faturas', String(r.faturas.length)],
            ['Transações', String(r.registros.length)],
            ['Soma conferida', formatMoney(r.somaBruta)],
            ['Regras do De-Para', r.itemRegras ? r.itemRegras.nome + ' (' + r.qtdRegras + ')' : 'nenhuma — tudo cai em "Precisa Validar"'],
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
            let detalhe = item.tipo === 'fatura'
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
                dbApagar(item.chave).then(function () { atualizarTudo(); });
            };
            li.appendChild(btn);
            lista.appendChild(li);
        });
    }

    function abrirPainel() {
        document.getElementById('painelDados').hidden = false;
    }

    function fecharPainel() {
        if (document.body.classList.contains('sem-dados')) return; // sem dados não há o que mostrar atrás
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

    async function exportarBackup() {
        const itens = await dbTodos();
        if (!itens.length) { alert('Não há nada guardado para exportar.'); return; }
        const backup = {
            formato: 'backup-gastos',
            versao: 1,
            criadoEm: new Date().toISOString(),
            arquivos: itens.map(function (i) {
                return { chave: i.chave, tipo: i.tipo, nome: i.nome, importadoEm: i.importadoEm, base64: bytesParaBase64(i.bytes) };
            })
        };
        const nome = 'backup-gastos-' + new Date().toISOString().slice(0, 10) + '.json';
        const blob = new Blob([JSON.stringify(backup)], { type: 'application/json' });
        const arquivo = typeof File === 'function' ? new File([blob], nome, { type: 'application/json' }) : null;
        // No celular, o menu "Compartilhar" permite salvar direto no Drive.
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

    async function apagarTudo() {
        if (!confirm('Apagar TODOS os dados guardados neste aparelho? Os arquivos originais no Drive não são afetados, mas aqui não dá pra desfazer.')) return;
        await dbLimpar();
        await atualizarTudo();
        renderizarPainel(['🗑️ Dados deste aparelho apagados.']);
    }

    // O botão de olho também precisa mascarar a "Soma conferida" do painel.
    const alternarValoresOriginal = window.alternarValores;
    window.alternarValores = function () {
        alternarValoresOriginal();
        renderizarPainel();
    };

    window.alternarPainel = alternarPainel;
    window.fecharPainel = fecharPainel;
    window.aoEscolherArquivos = aoEscolherArquivos;
    window.exportarBackup = exportarBackup;
    window.apagarTudo = apagarTudo;

    window.addEventListener('load', function () {
        atualizarTudo();
        if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
            navigator.serviceWorker.register('sw.js').catch(function () {});
        }
    });
})();

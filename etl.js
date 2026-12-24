// etl.js — porte em JavaScript do run_etl() de processa_faturas_final.py.
//
// Roda 100% no aparelho: recebe o TEXTO dos CSVs + regras + config do banco e
// devolve os mesmos registros que o Python gera pro dashboard. Qualquer mudança
// de regra aqui precisa ser espelhada lá (e vice-versa) enquanto os dois existirem.
// A validação é: mesmos CSVs => mesma soma, mesma contagem, mesmos registros.

(function (global) {
    'use strict';

    const CONFIG_BANCO_PADRAO = {
        nome_banco: 'Padrão (formato original do Pedro)',
        separador: ';',
        decimal: '.',
        encoding: 'utf-8',
        formato_data: '%d/%m/%Y',
        valor_parcela_unica: 'Única',
        colunas: {
            data_compra: 'Data de Compra',
            titular: 'Nome no Cartão',
            final_cartao: 'Final do Cartão',
            categoria_banco: 'Categoria',
            descricao: 'Descrição',
            parcela: 'Parcela',
            valor_us: 'Valor (em US$)',
            cotacao: 'Cotação (em R$)',
            valor_brl: 'Valor (em R$)'
        },
        padroes_exclusao_descricao: ['Pag Fatura Boleto', 'Inclus[ãa]o\\s*de\\s*Pagamento', 'Estorno\\s*Tarifa', 'Anuidade\\s*Diferenciada'],
        valores_exclusao_categoria: ['-'],
        prefixos_adquirente: ['IFD', 'MP', 'EBN', 'PG', 'DL', 'MEP']
    };

    const COLUNAS_OBRIGATORIAS = ['data_compra', 'final_cartao', 'descricao', 'parcela', 'valor_brl'];
    const COLUNAS_OPCIONAIS_PADRAO = { titular: '', categoria_banco: '-', valor_us: '0', cotacao: '0' };

    function temChave(obj, chave) {
        return Object.prototype.hasOwnProperty.call(obj, chave);
    }

    // Equivale ao config.setdefault(chave, valor) do Python (só o nível de cima).
    function mesclarConfig(config) {
        const final = {};
        const base = config && typeof config === 'object' ? config : {};
        Object.keys(base).forEach(function (k) { final[k] = base[k]; });
        Object.keys(CONFIG_BANCO_PADRAO).forEach(function (k) {
            if (!temChave(final, k)) final[k] = JSON.parse(JSON.stringify(CONFIG_BANCO_PADRAO[k]));
        });
        return final;
    }

    // Nomes de encoding do Python -> rótulos aceitos pelo TextDecoder do navegador.
    function normalizarEncoding(nome) {
        const n = String(nome || 'utf-8').trim().toLowerCase().replace(/_/g, '-');
        const mapa = { 'utf8': 'utf-8', 'utf-8-sig': 'utf-8', 'latin-1': 'latin1', 'latin1': 'latin1', 'cp1252': 'windows-1252', 'iso8859-1': 'iso-8859-1' };
        return mapa[n] || n;
    }

    function decodificar(bytes, encoding) {
        try {
            return new TextDecoder(normalizarEncoding(encoding)).decode(bytes);
        } catch (e) {
            return new TextDecoder('utf-8').decode(bytes);
        }
    }

    // Parser de CSV simples (aspas, aspas escapadas "", CRLF). Linhas em branco
    // são puladas, como o pandas faz por padrão.
    function lerCSV(texto, sep) {
        const linhas = [];
        let campo = '', linha = [], dentroAspas = false;
        let i = 0;
        if (texto.charCodeAt(0) === 0xFEFF) i = 1;
        for (; i < texto.length; i++) {
            const c = texto[i];
            if (dentroAspas) {
                if (c === '"') {
                    if (texto[i + 1] === '"') { campo += '"'; i++; }
                    else dentroAspas = false;
                } else {
                    campo += c;
                }
            } else if (c === '"') {
                dentroAspas = true;
            } else if (c === sep) {
                linha.push(campo); campo = '';
            } else if (c === '\n' || c === '\r') {
                if (c === '\r' && texto[i + 1] === '\n') i++;
                linha.push(campo); campo = '';
                if (!(linha.length === 1 && linha[0] === '')) linhas.push(linha);
                linha = [];
            } else {
                campo += c;
            }
        }
        if (campo !== '' || linha.length) {
            linha.push(campo);
            if (!(linha.length === 1 && linha[0] === '')) linhas.push(linha);
        }
        return linhas;
    }

    function paraNumero(texto, decimal) {
        let s = String(texto == null ? '' : texto).trim();
        if (s === '') return 0;
        if (decimal && decimal !== '.') s = s.split(decimal).join('.');
        if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(s)) return 0;
        return Number(s);
    }

    function extrairParcelas(parcelaStr) {
        const s = String(parcelaStr == null ? '' : parcelaStr).trim();
        if (s === 'Única' || s === '-' || s === '') return [1, 1];
        const m = s.match(/^(\d+)\/(\d+)/);
        if (m) return [parseInt(m[1], 10), parseInt(m[2], 10)];
        return [1, 1];
    }

    function escaparRegex(s) {
        return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }

    function limparNomeEstabelecimento(desc, prefixos) {
        if (!prefixos) prefixos = CONFIG_BANCO_PADRAO.prefixos_adquirente;
        // Asterisco obrigatório pra remover o prefixo do adquirente (ver Python).
        const padraoPrefixo = new RegExp('^(' + prefixos.map(escaparRegex).join('|') + ')\\s*\\*\\s*');
        let d = String(desc).replace(padraoPrefixo, '');
        d = d.replace(/^AIRBNB\s*\*\s*/, 'AIRBNB ');
        d = d.replace(/^(UBER|UBERRIDES)\s*\*?\s*(TRIP|HELP\.U)?.*/, 'UBER');
        d = d.replace(/\s+/g, ' ');
        return d.trim().toUpperCase();
    }

    function aplicarDePara(descBruta, regras, prefixos) {
        const descRaw = String(descBruta);
        const descLimpa = limparNomeEstabelecimento(descRaw, prefixos);
        if (temChave(regras, descLimpa)) return [regras[descLimpa].nome, regras[descLimpa].categoria];
        const upper = descRaw.toUpperCase();
        if (temChave(regras, upper)) return [regras[upper].nome, regras[upper].categoria];
        const chaves = Object.keys(regras);
        for (let i = 0; i < chaves.length; i++) {
            if (descLimpa.indexOf(chaves[i]) !== -1) return [regras[chaves[i]].nome, regras[chaves[i]].categoria];
        }
        return [descLimpa, 'Precisa Validar'];
    }

    // Converte um formato do strptime do Python (%d/%m/%Y etc.) num leitor de datas.
    // Mesmos padrões que o Python usa internamente pra cada diretiva.
    function criarLeitorData(formato) {
        const diretivas = {
            d: '(3[01]|[12]\\d|0[1-9]|[1-9]| [1-9])',
            m: '(1[0-2]|0[1-9]|[1-9])',
            Y: '(\\d\\d\\d\\d)',
            y: '(\\d\\d)',
            H: '(2[0-3]|[0-1]\\d|\\d)',
            M: '([0-5]\\d|\\d)',
            S: '(6[0-1]|[0-5]\\d|\\d)'
        };
        const ordem = [];
        let padrao = '';
        for (let i = 0; i < formato.length; i++) {
            const c = formato[i];
            if (c === '%' && i + 1 < formato.length) {
                const dir = formato[++i];
                if (dir === '%') { padrao += '%'; continue; }
                if (!diretivas[dir]) return function () { return null; };
                ordem.push(dir);
                padrao += diretivas[dir];
            } else if (/\s/.test(c)) {
                padrao += '\\s+';
            } else {
                padrao += escaparRegex(c);
            }
        }
        const re = new RegExp('^' + padrao + '$', 'i');
        return function (texto) {
            const m = String(texto).match(re);
            if (!m) return null;
            const v = {};
            ordem.forEach(function (dir, idx) { v[dir] = parseInt(m[idx + 1], 10); });
            let ano = v.Y !== undefined ? v.Y : (v.y !== undefined ? (v.y <= 68 ? 2000 + v.y : 1900 + v.y) : 1900);
            const mes = v.m !== undefined ? v.m : 1;
            const dia = v.d !== undefined ? v.d : 1;
            const diasNoMes = new Date(Date.UTC(ano, mes, 0)).getUTCDate();
            if (dia > diasNoMes) return null;
            return { ano: ano, mes: mes, dia: dia };
        };
    }

    function pad2(n) { return (n < 10 ? '0' : '') + n; }

    function mesDoArquivo(nome) {
        const m = /(\d{4})-(\d{2})/.exec(String(nome || ''));
        if (!m || +m[2] < 1 || +m[2] > 12) return null;
        return m[1] + '-' + m[2];
    }

    // arquivos: [{ nome, texto }] — texto já decodificado com o encoding do config.
    function processar(arquivos, configBruta, regrasBrutas) {
        const config = mesclarConfig(configBruta);
        const regras = regrasBrutas && typeof regrasBrutas === 'object' ? regrasBrutas : {};
        const cols = config.colunas || {};
        const avisos = [];
        const porArquivo = {};
        let linhasBrutas = [];

        arquivos.forEach(function (arq) {
            try {
                const tabela = lerCSV(arq.texto, config.separador);
                if (!tabela.length) { avisos.push(arq.nome + ': arquivo vazio — ignorado.'); return; }
                const cabecalho = tabela[0];
                const indice = {};
                // Traduz os nomes de coluna do banco pros nomes canônicos (como o rename do Python).
                Object.keys(cols).forEach(function (canonico) {
                    const pos = cabecalho.indexOf(cols[canonico]);
                    if (pos !== -1) indice[canonico] = pos;
                });
                const faltando = COLUNAS_OBRIGATORIAS.filter(function (c) { return indice[c] === undefined; });
                if (faltando.length) {
                    avisos.push(arq.nome + ': faltam as colunas ' + faltando.join(', ') + ' esperadas pela configuração do banco — arquivo ignorado.');
                    return;
                }
                const corpo = tabela.slice(1);
                // O pandas lê "Final do Cartão" como número quando a coluna inteira é
                // numérica (zeros à esquerda somem). Reproduzido aqui pra bater com o Python.
                const cartaoNumerico = corpo.length > 0 && corpo.every(function (l) { return /^\s*[+-]?\d+\s*$/.test(l[indice.final_cartao] || ''); });
                corpo.forEach(function (l) {
                    const reg = { _arquivo: arq.nome };
                    Object.keys(indice).forEach(function (c) { reg[c] = l[indice[c]] !== undefined ? l[indice[c]] : ''; });
                    Object.keys(COLUNAS_OPCIONAIS_PADRAO).forEach(function (c) { if (indice[c] === undefined) reg[c] = COLUNAS_OPCIONAIS_PADRAO[c]; });
                    if (cartaoNumerico) reg.final_cartao = String(parseInt(reg.final_cartao, 10));
                    linhasBrutas.push(reg);
                });
                porArquivo[arq.nome] = 0;
            } catch (e) {
                avisos.push('Erro lendo ' + arq.nome + ': ' + e.message);
            }
        });

        const valorUnica = config.valor_parcela_unica;
        if (valorUnica !== 'Única') {
            linhasBrutas.forEach(function (r) { if (String(r.parcela).trim() === valorUnica) r.parcela = 'Única'; });
        }

        const padroes = (config.padroes_exclusao_descricao || []).filter(function (p) { return p; });
        let regexExclusao = null;
        if (padroes.length) {
            try { regexExclusao = new RegExp('(' + padroes.join('|') + ')', 'i'); }
            catch (e) { avisos.push('Padrão de exclusão inválido na configuração do banco: ' + e.message); }
        }
        const categoriasExcluidas = config.valores_exclusao_categoria || [];
        linhasBrutas = linhasBrutas.filter(function (r) {
            if (regexExclusao && regexExclusao.test(String(r.descricao))) return false;
            if (categoriasExcluidas.indexOf(r.categoria_banco) !== -1) return false;
            return true;
        });

        let somaBruta = 0;
        linhasBrutas.forEach(function (r) { somaBruta += paraNumero(r.valor_brl, config.decimal); });

        const prefixos = config.prefixos_adquirente;
        const lerData = criarLeitorData(config.formato_data);
        const estadoParcelas = {}; // "descrição|total" -> [parcela atual, valor da parcela]
        const registros = [];

        linhasBrutas.forEach(function (r) {
            const dataCompra = String(r.data_compra).trim();
            const finalCartao = String(r.final_cartao).trim();
            const descRaw = String(r.descricao).trim();
            const parcelaStr = String(r.parcela).trim();
            const valorBr = paraNumero(r.valor_brl, config.decimal);
            const valorUs = paraNumero(r.valor_us, config.decimal);
            const cotacao = paraNumero(r.cotacao, config.decimal);

            const dp = aplicarDePara(r.descricao, regras, prefixos);

            const parc = extrairParcelas(parcelaStr);
            if (parc[1] > 1) {
                const chave = descRaw + '|' + parc[1];
                if (!estadoParcelas[chave] || parc[0] > estadoParcelas[chave][0]) estadoParcelas[chave] = [parc[0], valorBr, parc[1]];
            }

            const dt = lerData(dataCompra);
            const mesAno = dt ? pad2(dt.mes) + '/' + dt.ano : 'Desconhecido';
            const dataIso = dt ? dt.ano + '-' + pad2(dt.mes) + '-' + pad2(dt.dia) : dataCompra;

            registros.push({
                Data: dataIso,
                DataExibicao: dataCompra,
                MesAno: mesAno,
                Cartao: finalCartao,
                EstabelecimentoBruto: descRaw,
                Estabelecimento: dp[0],
                Categoria: dp[1],
                Parcela: parcelaStr,
                Valor: valorBr,
                ValorUS: valorUs,
                Cotacao: cotacao,
                Internacional: valorUs !== 0 ? 1 : 0,
                // Só no app (o Python não tem): mês da fatura de onde a linha veio,
                // tirado do nome do arquivo (Fatura_2026-08-05.csv -> "2026-08").
                // Usado pra saber em que fatura cai cada parcela futura.
                FaturaMes: mesDoArquivo(r._arquivo)
            });
            porArquivo[r._arquivo] = (porArquivo[r._arquivo] || 0) + 1;
        });

        let compromissos = 0;
        Object.keys(estadoParcelas).forEach(function (k) {
            const e = estadoParcelas[k];
            if (e[2] > e[0]) compromissos += (e[2] - e[0]) * e[1];
        });

        // Mesma coluna "Ocorrencia" do Python (groupby(...).cumcount()).
        const contagem = {};
        registros.forEach(function (r) {
            const chave = [r.Data, r.Cartao, r.EstabelecimentoBruto, r.Parcela, r.Valor].join('\u0001');
            r.Ocorrencia = contagem[chave] || 0;
            contagem[chave] = r.Ocorrencia + 1;
        });

        return {
            registros: registros,
            compromissos: Math.round(compromissos * 100) / 100,
            somaBruta: somaBruta,
            avisos: avisos,
            porArquivo: porArquivo,
            config: config
        };
    }

    global.ETL = {
        CONFIG_BANCO_PADRAO: CONFIG_BANCO_PADRAO,
        mesclarConfig: mesclarConfig,
        decodificar: decodificar,
        lerCSV: lerCSV,
        extrairParcelas: extrairParcelas,
        limparNomeEstabelecimento: limparNomeEstabelecimento,
        aplicarDePara: aplicarDePara,
        criarLeitorData: criarLeitorData,
        processar: processar
    };
})(typeof window !== 'undefined' ? window : globalThis);

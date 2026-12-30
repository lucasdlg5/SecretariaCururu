# Secretaria Cururu v2 — Design Document

**Date:** 2026-12-30  
**Branch:** `feat/cururu-assistant-v2`  
**Status:** Approved by user (Abordagem 1 + weekly wake-up cadence)

## 1. Intent & Why

Transformar a **Secretaria Cururu** em uma assistente doméstica inteligente, feminina, simpática e informal no grupo do Telegram **Casa das Nenê** (Asminn + Rezno) para ajudar a gerenciar as contas fixas da casa, detectar arquivos colocados manualmente no Google Drive, identificar anomalias/aumentos de consumo e tarifas, e calcular automaticamente o racha **50/50** entre Rezno e Asminn.

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- Persona feminina, leve, informal, focada no assunto (redireciona brincadeiras/desvios com humor gentil sem sair do contexto de contas da casa).
- Rotina de **"acordar" 1 vez por semana** (segundas às 09:00 BRT / `0 12 * * 1` UTC) + `/acordar` sob demanda, evitando spam no Telegram.
- `DriveWatcherService` varrendo a pasta `Contas Mensais` no Google Drive, identificando arquivos novos manuais, atualizando o banco e gerando análise comparativa.
- Classificação rigorosa de `COMPROVANTE` vs `FATURA` (ex.: comprovantes Mercado Pago com "Titular do boleto"), separação estrita entre `paid_at` e `due_date`, e competência correta (legendas + virada de mês até dia 12).
- Reorganização real dos arquivos de `#8-Novembro/2026` e `#9-Dezembro/2026` no Google Drive e limpeza de duplicatas (via lixeira reversível) + ajuste de provedores no banco.
- Racha **50/50** exato entre Rezno e Asminn (no `/racha`, `/status`, briefing semanal e Dashboard).
- Botão de captura ao vivo no Dashboard (`Na fila...` → `Rodando (Passo X/Y)` + painel expansível `"Ver rodando"` com logs em polling de 3s).
- Correção do fallback do Supabase Storage (sanitização de chaves sem `#` / acentos) e repasse opcional de secrets OAuth2 no workflow do Worker.

### Non-Goals & Policy Constraints
- **Sem bypass de CAPTCHA / anti-bot:** `Internet - NJCI` fica em `MANUAL_REMINDER` (fluxo legítimo manual via Drive ou Telegram).
- Sem bloqueio por migrações SQL manuais no Supabase: compatibilidade automática com o schema atual (`stripOptionalBiCycleFields` / `isMissingColumnError`).
- Sem migração para SSE/WebSockets pesados no Render Free (`512 MB RAM`).

## 3. Approaches Considered

1. **Abordagem 1 (Escolhida):** Backend no Render como cérebro (`DriveWatcherService`, `CururuAgentService`, `HouseAnalyzer`), cron semanal no GitHub Actions acordando `POST /api/assistant/wake-up`, Worker atualizando `execution_logs` ao vivo passo a passo, Dashboard em polling de 3s, e compatibilidade zero-bloqueio com o schema atual do Supabase.
2. **Abordagem 2:** Tabelas obrigatórias novas no Supabase + SSE no Fastify. Descartada por exigir SQL manual antes de subir e aumentar pressão de memória no Render Free.
3. **Abordagem 3:** Rodar Drive Watcher e briefing no GitHub Actions Worker. Descartada por exigir duplicação de credenciais OAuth2/Gemini no GitHub Actions e dividir a lógica da assistente em dois serviços.

## 4. Architecture Decisions

- **LLM:** `@google/genai` >= `3.8.0` usando `gemini-helium` via Interactions API (`ai.interactions.create`), com fallback determinístico quando `GEMINI_API_KEY` não estiver disponível ou falhar.
- **Wake-up Schedule:** 1x por semana (`cron: "0 12 * * 1"` — segundas 09:00 BRT) + `/acordar`.
- **Group Chat ID Persistence:** auto-descoberta em `my_chat_member` / mensagens de grupo e persistência em `execution_logs` (`status = 'BOT_GROUP_CONFIG'`, `step_reached = 'TELEGRAM_GROUP_CHAT_ID'`), com fallback para `TELEGRAM_GROUP_CHAT_ID` / IDs numéricos em `TELEGRAM_ALLOWED_CHAT_IDS`.
- **Providers Mode:** `Aluguel Mensal`, `Condomínio Residencial`, `Internet - NJCI` e `Água - SAAE Jacareí` em `MANUAL_REMINDER`; `Luz - EDP` e `Gás - Comgás` em `WEB_AUTOMATION`.
- **Group Reply Gate:** responde sempre a arquivos/fotos, menções (`cururu` / `@bot`), replies ao bot e palavras-chave financeiras da casa. Sem double-message ruidoso de inatividade dentro de grupos.
- **Optional Migration:** `supabase/migrations/0004_assistant_and_live_capture.sql` criada como evolução aditiva opcional.

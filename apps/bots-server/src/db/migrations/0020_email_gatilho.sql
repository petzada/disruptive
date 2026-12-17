-- 0020 (parte 2): gatilho de rotina `email` (spec M4-02 [4.2.2], issue #287). Faixa reservada do e-mail.
-- Aditiva e compatível com rollback para a imagem anterior: só alarga o CHECK de `routine_run.trigger_source` para
-- aceitar `email` (a imagem anterior nunca grava esse valor).

ALTER TABLE routine_run DROP CONSTRAINT routine_run_trigger_source_check;
ALTER TABLE routine_run ADD CONSTRAINT routine_run_trigger_source_check
  CHECK (trigger_source IN ('cron', 'github', 'webhook', 'manual', 'email'));

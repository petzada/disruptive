-- 0026: motivo tipado da falha de um turno (#350). Aditiva e compatível com rollback: a imagem anterior ignora a
-- coluna. Só códigos que o dono resolve com uma ação entram aqui, nunca texto do provedor.
ALTER TABLE bot_turn
  ADD COLUMN failure text CONSTRAINT bot_turn_failure_check CHECK (failure IS NULL OR failure IN ('login_required'));

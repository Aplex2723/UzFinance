-- Gastos fijos: un cobro que se repite cada mes el mismo día (crédito, renta, colegiatura, seguro…), por un número de pagos
-- o sin fin. Distinto de MSI: no nace de una compra ni de un estado de cuenta; lo da de alta la persona (app o MCP).
-- Cada cobro se vuelve un gasto real en dbo.transactions el día que toca (fixed_charge_id + fixed_seq), así cuenta en el mes correcto.
CREATE TABLE dbo.fixed_charges (
  id            INT IDENTITY(1,1) PRIMARY KEY,
  name          NVARCHAR(120) NOT NULL,
  amount_cents  BIGINT        NOT NULL,
  card_id       INT           NOT NULL CONSTRAINT fk_fixed_card REFERENCES dbo.cards(id),
  category_id   INT           NULL     CONSTRAINT fk_fixed_category REFERENCES dbo.categories(id) ON DELETE SET NULL,
  first_on      DATE          NOT NULL,  -- primer cobro; los siguientes, el mismo día de cada mes (o el último si no existe)
  n_total       SMALLINT      NULL,      -- número de pagos; NULL = sin fin (hasta que se termine)
  posted_count  SMALLINT      NOT NULL CONSTRAINT df_fixed_posted DEFAULT 0,  -- cobros ya procesados (registrados u omitidos por ser previos al alta)
  ended_on      DATE          NULL,      -- terminado a mano: no se registra ningún cobro posterior
  notes         NVARCHAR(300) NULL,
  created_at    DATETIME2(0)  NOT NULL CONSTRAINT df_fixed_created DEFAULT SYSUTCDATETIME(),
  updated_at    DATETIME2(0)  NOT NULL CONSTRAINT df_fixed_updated DEFAULT SYSUTCDATETIME(),
  CONSTRAINT ck_fixed_amount CHECK (amount_cents > 0),
  CONSTRAINT ck_fixed_n CHECK (n_total IS NULL OR (n_total BETWEEN 1 AND 600)),
  CONSTRAINT ck_fixed_posted CHECK (posted_count >= 0)
);

ALTER TABLE dbo.transactions ADD
  fixed_charge_id INT      NULL,
  fixed_seq       SMALLINT NULL;

-- (EXEC: las columnas nuevas de transactions no existen aún al compilar el lote)
EXEC('ALTER TABLE dbo.transactions ADD CONSTRAINT fk_tx_fixed FOREIGN KEY (fixed_charge_id) REFERENCES dbo.fixed_charges(id) ON DELETE SET NULL');
-- Un cobro (gasto fijo, número de pago) se registra una sola vez aunque dos procesos lo intenten a la vez.
EXEC('CREATE UNIQUE INDEX uq_tx_fixed ON dbo.transactions (fixed_charge_id, fixed_seq) WHERE fixed_charge_id IS NOT NULL');

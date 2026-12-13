-- Commonwealth Frontier RP: MySQL 8 / MariaDB 10.5+ schema.
-- The server creates and migrates these tables itself on start (server/storage.ts, MIGRATIONS).
-- This file is for DBAs who prefer to create them by hand; it is generated from MIGRATIONS.

CREATE TABLE IF NOT EXISTS cfrp_schema_migrations (
  version INT NOT NULL,
  name VARCHAR(128) NOT NULL,
  applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (version)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Migration 1: initial schema
CREATE TABLE IF NOT EXISTS cfrp_accounts (
  account_id CHAR(32) NOT NULL,
  created_at BIGINT NOT NULL,
  last_seen_at BIGINT NOT NULL,
  last_nickname VARCHAR(64) NOT NULL DEFAULT '',
  username VARCHAR(20) NULL,
  username_lower VARCHAR(20) NULL,
  pin_hash VARCHAR(160) NULL,
  pin_failures INT NOT NULL DEFAULT 0,
  locked_until BIGINT NOT NULL DEFAULT 0,
  last_login_at BIGINT NOT NULL DEFAULT 0,
  next_character_number INT NOT NULL DEFAULT 1,
  last_character_id VARCHAR(8) NULL,
  online_character_id VARCHAR(8) NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (account_id),
  KEY idx_accounts_username (username_lower)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS cfrp_characters (
  account_id CHAR(32) NOT NULL,
  character_id VARCHAR(8) NOT NULL,
  name VARCHAR(32) NOT NULL,
  name_lower VARCHAR(32) NULL,
  faction VARCHAR(16) NOT NULL,
  faction_rank INT NOT NULL DEFAULT 0,
  level INT NOT NULL DEFAULT 1,
  created_at BIGINT NOT NULL,
  last_played_at BIGINT NOT NULL DEFAULT 0,
  deleted_at BIGINT NULL,
  data LONGTEXT NOT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (account_id, character_id),
  KEY idx_characters_name (name_lower),
  KEY idx_characters_faction (faction, faction_rank),
  CONSTRAINT fk_characters_account FOREIGN KEY (account_id) REFERENCES cfrp_accounts (account_id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS cfrp_bounties (
  character_key VARCHAR(40) NOT NULL,
  target_name VARCHAR(64) NOT NULL,
  amount INT NOT NULL,
  escrow INT NOT NULL DEFAULT 0,
  reasons TEXT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (character_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS cfrp_heist_cooldowns (
  safe_id VARCHAR(64) NOT NULL,
  ready_at BIGINT NOT NULL,
  PRIMARY KEY (safe_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS cfrp_owner_bindings (
  discord_id VARCHAR(32) NOT NULL,
  account_id CHAR(32) NOT NULL,
  bound_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (discord_id, account_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS cfrp_bans (
  account_id CHAR(32) NOT NULL,
  reason VARCHAR(255) NOT NULL DEFAULT '',
  banned_by VARCHAR(64) NOT NULL DEFAULT '',
  banned_at BIGINT NOT NULL,
  PRIMARY KEY (account_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS cfrp_locations (
  location_key VARCHAR(64) NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (location_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS cfrp_audit_log (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  logged_at DATETIME(3) NOT NULL,
  category VARCHAR(32) NOT NULL,
  message TEXT NOT NULL,
  PRIMARY KEY (id),
  KEY idx_audit_time (logged_at),
  KEY idx_audit_category (category, logged_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO cfrp_schema_migrations (version, name) VALUES (1, 'initial schema');

-- Migration 2: master careers
ALTER TABLE cfrp_characters
  ADD COLUMN career VARCHAR(16) NULL AFTER level,
  ADD COLUMN career_level INT NOT NULL DEFAULT 0 AFTER career,
  ADD COLUMN career_xp BIGINT NOT NULL DEFAULT 0 AFTER career_level,
  ADD COLUMN career_master TINYINT(1) NOT NULL DEFAULT 0 AFTER career_xp,
  ADD KEY idx_characters_career (career, career_level, career_xp);

INSERT IGNORE INTO cfrp_schema_migrations (version, name) VALUES (2, 'master careers');

-- Migration 3: vendor stock
CREATE TABLE IF NOT EXISTS cfrp_vendor_stock (
  vendor_id VARCHAR(32) NOT NULL,
  item_key VARCHAR(32) NOT NULL,
  quantity INT NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (vendor_id, item_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO cfrp_schema_migrations (version, name) VALUES (3, 'vendor stock');

-- Migration 4: player gangs
CREATE TABLE IF NOT EXISTS cfrp_gangs (
  gang_id VARCHAR(32) NOT NULL,
  name VARCHAR(32) NOT NULL,
  tag VARCHAR(8) NOT NULL,
  bank BIGINT NOT NULL DEFAULT 0,
  data MEDIUMTEXT NOT NULL,
  updated_at BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (gang_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO cfrp_schema_migrations (version, name) VALUES (4, 'player gangs');

/*******************************************************************************
*                                                                              *
*   !!! WARNING - DO NOT MODIFY WITHOUT AUTHORIZATION !!!                      *
*                                                                              *
*   I SHOULD NOT CHANGE ANY CODE WITHOUT ASKING JOVI ABOUT IT                  *
*                                                                              *
*   Contact: Jovi Medina (@jovimedina)                                         *
*   Any changes must be approved BEFORE implementation.                        *
*                                                                              *
*******************************************************************************/


const { Pool } = require("pg");

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
});

// Initialize database schema
const initDB = async () => {
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS templates (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name VARCHAR(255) NOT NULL,
        description TEXT,
        html_template TEXT NOT NULL,
        text_template TEXT,
        variables JSONB DEFAULT '[]',
        conditions JSONB DEFAULT '[]',
        status VARCHAR(50) DEFAULT 'draft',
        version INTEGER DEFAULT 1,
        fingerprint VARCHAR(64),
        created_by VARCHAR(255),
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS users (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        email VARCHAR(255) UNIQUE NOT NULL,
        display_name VARCHAR(255),
        title VARCHAR(255),
        department VARCHAR(255),
        phone VARCHAR(50),
        assigned_template UUID REFERENCES templates(id),
        signature_enabled BOOLEAN DEFAULT true,
        custom_variables JSONB DEFAULT '{}',
        last_processed TIMESTAMP,
        emails_processed INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS analytics_impressions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        template_id UUID REFERENCES templates(id),
        user_id UUID REFERENCES users(id),
        recipient_domain VARCHAR(255),
        email_client VARCHAR(100),
        created_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS analytics_clicks (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        template_id UUID REFERENCES templates(id),
        user_id UUID REFERENCES users(id),
        link_url TEXT,
        recipient_domain VARCHAR(255),
        created_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS rules (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name VARCHAR(255) NOT NULL,
        priority INTEGER DEFAULT 0,
        enabled BOOLEAN DEFAULT true,
        conditions JSONB DEFAULT '{}',
        actions JSONB DEFAULT '{}',
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_impressions_template ON analytics_impressions(template_id);
      CREATE INDEX IF NOT EXISTS idx_impressions_created ON analytics_impressions(created_at);
      CREATE INDEX IF NOT EXISTS idx_clicks_template ON analytics_clicks(template_id);
      CREATE INDEX IF NOT EXISTS idx_clicks_created ON analytics_clicks(created_at);
      CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
    `);
    console.log("Database schema initialized");
  } finally {
    client.release();
  }
};

module.exports = { pool, initDB };

#!/usr/bin/env bash
# ==============================================================================
# Enterprise VPS Deployment Automation Script for WA-Auto & Fish Business
# Target OS: Ubuntu 24.04 LTS (x86_64)
# Installs: Node.js 22 LTS, Native PostgreSQL 16, Chromium, FFmpeg, PM2, Nginx, SSL
# ==============================================================================

set -e

# Colors for terminal output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

echo -e "${BLUE}==================================================================${NC}"
echo -e "${BLUE}🚀 Starting WA-Auto Enterprise Cloud VPS Setup (Ubuntu 24.04 LTS)${NC}"
echo -e "${BLUE}==================================================================${NC}"

# Check if running as root
if [ "$EUID" -ne 0 ]; then
  echo -e "${RED}❌ Please run this script as root (e.g. sudo bash setup-ubuntu-vps.sh)${NC}"
  exit 1
fi

# 1. System Update & Essential Tools
echo -e "\n${YELLOW}[1/8] Updating apt packages and installing build tools...${NC}"
apt-get update -y && apt-get upgrade -y
apt-get install -y curl wget git unzip build-essential ufw software-properties-common ca-certificates gnupg

# 2. Configure Firewall (UFW)
echo -e "\n${YELLOW}[2/8] Configuring UFW Firewall (SSH, HTTP, HTTPS)...${NC}"
ufw allow OpenSSH
ufw allow 80/tcp
ufw allow 443/tcp
ufw --force enable
echo -e "${GREEN}✅ Firewall enabled with ports 22, 80, and 443 open.${NC}"

# 3. Install Node.js 22 LTS
echo -e "\n${YELLOW}[3/8] Installing Node.js 22 LTS & NPM...${NC}"
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt-get install -y nodejs
echo -e "${GREEN}✅ Node.js $(node -v) and NPM $(npm -v) installed.${NC}"

# 4. Install Native PostgreSQL 16
echo -e "\n${YELLOW}[4/8] Installing Native PostgreSQL 16 Database Engine...${NC}"
apt-get install -y postgresql postgresql-contrib

# Generate secure password for wa_admin
DB_PASS=$(openssl rand -base64 16 | tr -dc 'a-zA-Z0-9' | head -c 16)
DB_USER="wa_admin"
DB_NAME="wa_auto_prod"

# Setup PostgreSQL Database & User
echo -e "${YELLOW}Configuring PostgreSQL user: ${DB_USER} and database: ${DB_NAME}...${NC}"
sudo -u postgres psql -c "CREATE USER ${DB_USER} WITH PASSWORD '${DB_PASS}';" || true
sudo -u postgres psql -c "CREATE DATABASE ${DB_NAME} OWNER ${DB_USER};" || true
sudo -u postgres psql -c "GRANT ALL PRIVILEGES ON DATABASE ${DB_NAME} TO ${DB_USER};"
sudo -u postgres psql -d ${DB_NAME} -c "CREATE EXTENSION IF NOT EXISTS \"uuid-ossp\";"
sudo -u postgres psql -d ${DB_NAME} -c "CREATE EXTENSION IF NOT EXISTS \"pgcrypto\";"

systemctl enable postgresql
systemctl restart postgresql
echo -e "${GREEN}✅ PostgreSQL 16 installed and running on port 5432.${NC}"

# 5. Install Chromium & Headless Browser Dependencies (Critical for WhatsApp Web)
echo -e "\n${YELLOW}[5/8] Installing Chromium, FFmpeg and GUI rendering dependencies...${NC}"
apt-get install -y \
    chromium-browser \
    ffmpeg \
    libnss3 \
    libatk-bridge2.0-0 \
    libdrm2 \
    libxkbcommon0 \
    libgbm1 \
    libasound2t64 \
    fonts-liberation \
    libappindicator3-1 \
    libxss1 \
    xdg-utils \
    xvfb

echo -e "${GREEN}✅ Chromium and Media codecs installed successfully.${NC}"

# 6. Install PM2 & Process Managers
echo -e "\n${YELLOW}[6/8] Installing PM2 Process Manager globally...${NC}"
npm install -g pm2
pm2 startup systemd -u root --hp /root || true
echo -e "${GREEN}✅ PM2 installed and systemd service configured.${NC}"

# 7. Install Nginx & Certbot for SSL
echo -e "\n${YELLOW}[7/8] Installing Nginx Reverse Proxy & Certbot...${NC}"
apt-get install -y nginx certbot python3-certbot-nginx
systemctl enable nginx
systemctl start nginx
echo -e "${GREEN}✅ Nginx installed and running.${NC}"

# 8. Summary & Environment Credentials
echo -e "\n${BLUE}==================================================================${NC}"
echo -e "${GREEN}🎉 CONGRATULATIONS! VPS Environment Setup is COMPLETE!${NC}"
echo -e "${BLUE}==================================================================${NC}"
echo -e "📋 ${YELLOW}POSTGRESQL DATABASE CREDENTIALS (SAVE THESE!):${NC}"
echo -e "   • Host:     ${GREEN}localhost (127.0.0.1)${NC}"
echo -e "   • Port:     ${GREEN}5432${NC}"
echo -e "   • Database: ${GREEN}${DB_NAME}${NC}"
echo -e "   • Username: ${GREEN}${DB_USER}${NC}"
echo -e "   • Password: ${GREEN}${DB_PASS}${NC}"
echo -e "   • Connection URI: ${GREEN}postgresql://${DB_USER}:${DB_PASS}@localhost:5432/${DB_NAME}${NC}"
echo -e "------------------------------------------------------------------"
echo -e "💡 Next Steps:"
echo -e "   1. Put these credentials in your .env file on the server."
echo -e "   2. Run database migration: node backend/scripts/migrate-sqlite-to-pg.js"
echo -e "   3. Start services with PM2: pm2 start deploy/ecosystem.config.js"
echo -e "   4. Connect SSL via Certbot: certbot --nginx -d yourdomain.com"
echo -e "${BLUE}==================================================================${NC}"

# Save credentials to a secure local file on the server
cat <<EOF > /root/wa_auto_db_credentials.txt
DATABASE_URL=postgresql://${DB_USER}:${DB_PASS}@localhost:5432/${DB_NAME}
PG_HOST=localhost
PG_PORT=5432
PG_DATABASE=${DB_NAME}
PG_USER=${DB_USER}
PG_PASSWORD=${DB_PASS}
EOF
chmod 600 /root/wa_auto_db_credentials.txt
echo -e "${GREEN}Credentials safely archived at: /root/wa_auto_db_credentials.txt${NC}"


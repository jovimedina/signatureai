#!/bin/bash
# SignatureAI Health Check

ALERT_EMAIL="jmedina@surterreproperties.com"
LOG="/var/log/signatureai-health.log"

check_service() {
    if ! systemctl is-active --quiet $1; then
        echo "[$(date)] ALERT: $1 is DOWN - attempting restart" >> $LOG
        systemctl restart $1
        if ! systemctl is-active --quiet $1; then
            echo "SignatureAI Alert: $1 service is DOWN and failed to restart" | mail -s "SignatureAI Service Alert" $ALERT_EMAIL 2>/dev/null
        fi
    fi
}

# Check all services
check_service signatureai
check_service signatureai-smtp
check_service postfix
check_service opendkim
check_service nginx

# Check if port 25 is listening
if ! ss -tlnp | grep -q ":25 "; then
    echo "[$(date)] ALERT: Port 25 not listening" >> $LOG
fi

# Check cert expiry (warn if < 14 days)
CERT_EXPIRY=$(openssl x509 -in /etc/letsencrypt/live/signatures.surterreproperties.com/cert.pem -noout -enddate | cut -d= -f2)
EXPIRY_EPOCH=$(date -d "$CERT_EXPIRY" +%s)
NOW_EPOCH=$(date +%s)
DAYS_LEFT=$(( (EXPIRY_EPOCH - NOW_EPOCH) / 86400 ))

if [ $DAYS_LEFT -lt 14 ]; then
    echo "[$(date)] WARNING: SSL cert expires in $DAYS_LEFT days" >> $LOG
fi

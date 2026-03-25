#!/bin/bash
# Check if SignatureAI SMTP is responding
nc -z -w 3 127.0.0.1 10025
if [ $? -ne 0 ]; then
    echo "SignatureAI SMTP not responding - enabling bypass"
    # Disable content filter temporarily
    sudo postconf -e "content_filter = "
    sudo postfix reload
    # Alert
    echo "ALERT: SignatureAI down at $(date)" | mail -s "SignatureAI Alert" jmedina@surterreproperties.com
else
    # Ensure content filter is enabled
    CURRENT=$(postconf -h content_filter)
    if [ -z "$CURRENT" ]; then
        echo "SignatureAI back up - re-enabling"
        sudo postconf -e "content_filter = signatureai:127.0.0.1:10025"
        sudo postfix reload
    fi
fi

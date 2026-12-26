# The egress proxy: Squid from Alpine's packages, on a base pinned by digest.
# Rebuild to pick up Squid security fixes, and move the digest with the tag.
FROM alpine:3.23@sha256:469c9ea410b9215eaee7976ba6c0639039b444be8e5d638f7abbada189971eb2
RUN apk add --no-cache squid
COPY squid.conf compose.conf allowed-domains.txt /etc/squid/
RUN squid -k parse -f /etc/squid/squid.conf && squid -k parse -f /etc/squid/compose.conf
USER squid
EXPOSE 3128
ENTRYPOINT ["squid", "-N", "-f"]
CMD ["/etc/squid/squid.conf"]

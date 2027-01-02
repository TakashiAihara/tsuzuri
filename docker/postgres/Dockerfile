# pgvector on top of the PGroonga image.
#
# PGroonga is no longer used. It is here for databases from before
# 0011_search_bigrams.sql: dropping their old index takes the library that made
# it. New databases never touch it, and any PostgreSQL with pgvector will do.
FROM groonga/pgroonga:4.0.8-debian-18

RUN apt-get update \
    && apt-get install -y --no-install-recommends postgresql-18-pgvector \
    && rm -rf /var/lib/apt/lists/*

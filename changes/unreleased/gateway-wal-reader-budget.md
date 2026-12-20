### Tests

- The gateway receipt test now uses the normal lock timeout for setup writes. It still checks that completed receipts can be read while another writer holds the database lock, with an 80 ms lock wait limit on the reader.

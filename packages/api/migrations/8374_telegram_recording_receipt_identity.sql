-- [COMP:api/channel-recording] Find the reviewed recorder for one bot without reading other installations' receipts.
CREATE INDEX channel_recording_recovery_receipts_installation
  ON channel_recording_recovery_receipts (
    (snapshot->>'integrationId'), (snapshot->>'botId'), (snapshot->'sourceSnapshot'->>'workspaceId')
  );

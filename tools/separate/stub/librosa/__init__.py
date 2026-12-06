# Stand-in librosa: only filters.mel, which the model configs use, to avoid installing all of librosa and its chain of dependencies.
from . import filters
